"""Approvals: the roles matrix, separation of duties, counts, edits, rejection, expiry, the webhook and cancellation."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import hmac
import json
from typing import Any

import httpx
from atliq.agents.idempotency import derive_idempotency_key
from fastapi import FastAPI, Request

from atliq_agentbuilder.platform.approvals import expire_due
from conftest import ServerThread, create_agent, start_run, wait_for

SMALL = {"order_id": "O-1001", "message": "I want a refund"}
MEDIUM = {"order_id": "O-1042", "message": "I want a refund"}
LARGE = {"order_id": "O-2002", "message": "I want a refund"}
CARE = {"id": "care-1", "roles": ["care"], "claims": {"tenant": "acme"}}


async def pending(api: httpx.AsyncClient, run_id: str) -> list[dict[str, Any]]:
    return (await api.get("/v1/approvals", params={"run_id": run_id, "status": "pending"})).json()["data"]


async def decide(platform: Any, key: str, approval_id: str, **body: Any) -> httpx.Response:
    async with platform.client(key) as c:
        return await c.post(f"/v1/approvals/{approval_id}/decision", json=body)


async def test_a_small_refund_needs_no_human(demo: httpx.AsyncClient, tools_server: Any) -> None:
    run = await start_run(demo, "approval-demo", SMALL, principal=CARE)
    done = await wait_for(demo, run["id"])
    assert done["status"] == "succeeded" and done["output"]["status"] == "refunded"
    assert (await demo.get("/v1/approvals")).json()["data"] == []
    assert len(tools_server.refunds) == 1 and tools_server.refunds[0]["amount"] == 1200


async def test_a_large_refund_pauses_and_the_roles_matrix_applies(platform: Any, demo: httpx.AsyncClient, tools_server: Any) -> None:
    run = await start_run(demo, "approval-demo", MEDIUM, principal=CARE)
    waiting = await wait_for(demo, run["id"], ("waiting_approval", "failed", "succeeded"))
    assert waiting["status"] == "waiting_approval" and waiting["current_step"] == "approve"
    (approval,) = await pending(demo, run["id"])
    assert approval["kind"] == "step" and approval["step_id"] == "approve" and approval["title"] == "Approve refund"
    assert approval["roles"] == ["finance_lead"] and approval["approvals_required"] == 1 and approval["separation_of_duties"] is True
    assert approval["editable"] == ["amount"] and approval["payload"] == {"amount": 8400}
    assert approval["policy"]["approvals_required"] == 1 and approval["expires_at"]
    assert approval["evidence"]["input"] == MEDIUM and approval["evidence"]["steps"]["lookup"]["output"]["total"] == 8400
    assert approval["requested_by"] == "care-1" and approval["agent_id"] == "approval-demo"
    assert tools_server.refunds == []  # nothing is refunded while waiting

    denied = await decide(platform, "ab-care-key", approval["id"], decision="approve")
    assert denied.status_code == 403 and denied.json()["error"]["code"] == "APPROVER_NOT_ALLOWED"
    assert "finance_lead" in denied.json()["error"]["details"]["reason"]
    assert (await decide(platform, "ab-norole-key", approval["id"], decision="approve")).status_code == 403
    assert (await demo.get(f"/v1/runs/{run['id']}")).json()["status"] == "waiting_approval"

    ok = await decide(platform, "ab-fin2-key", approval["id"], decision="approve", comment="ok")
    assert ok.status_code == 200 and ok.json()["status"] == "approved"
    assert ok.json()["decisions"][0]["approver"] == "fin2" and ok.json()["decisions"][0]["roles"] == ["finance_lead"]
    assert ok.json()["decided_by"] == ["fin2"] and ok.json()["decision_comment"] == "ok" and ok.json()["decided_at"]
    again = await decide(platform, "ab-dev-key-0001", approval["id"], decision="approve")
    assert again.status_code == 409 and again.json()["error"]["code"] == "ALREADY_DECIDED"

    done = await wait_for(demo, run["id"])
    assert done["status"] == "succeeded" and done["output"]["refund"]["amount"] == 8400.0
    assert len(tools_server.refunds) == 1
    steps = (await demo.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
    refund_step = next(s for s in steps if s["step_id"] == "refund")
    (call,) = refund_step["tool_calls"]
    assert call["idempotency_key"] == derive_idempotency_key(run["id"], "refund", "step:refund")
    assert tools_server.calls[-1]["headers"]["idempotency-key"] == call["idempotency_key"]
    approve_step = next(s for s in steps if s["step_id"] == "approve")
    assert approve_step["approval_id"] == approval["id"] and approve_step["output"]["approvers"] == ["fin2"]


async def test_the_runs_own_principal_cannot_approve(platform: Any, demo: httpx.AsyncClient) -> None:
    run = await start_run(demo, "approval-demo", MEDIUM, principal={"id": "fin2", "roles": ["finance_lead"]})
    await wait_for(demo, run["id"], ("waiting_approval",))
    (approval,) = await pending(demo, run["id"])
    r = await decide(platform, "ab-fin2-key", approval["id"], decision="approve")
    assert r.status_code == 403 and "separation of duties" in r.json()["error"]["message"]
    assert (await decide(platform, "ab-dev-key-0001", approval["id"], decision="approve")).status_code == 200


async def test_an_edit_cannot_get_around_separation_of_duties_or_the_roles(platform: Any, demo: httpx.AsyncClient) -> None:
    run = await start_run(demo, "approval-demo", MEDIUM, principal={"id": "fin2", "roles": ["finance_lead"]})
    await wait_for(demo, run["id"], ("waiting_approval",))
    (approval,) = await pending(demo, run["id"])
    own = await decide(platform, "ab-fin2-key", approval["id"], decision="edit", edits={"amount": 1})  # the run's own principal
    assert own.status_code == 403 and own.json()["error"]["code"] == "APPROVER_NOT_ALLOWED"
    other_role = await decide(platform, "ab-care-key", approval["id"], decision="edit", edits={"amount": 1})  # lacks the role
    assert other_role.status_code == 403
    (still,) = await pending(demo, run["id"])
    assert still["payload"] == approval["payload"] and still["decisions"] == []


async def test_the_default_principal_is_the_key_name(platform: Any, demo: httpx.AsyncClient) -> None:
    run = await start_run(demo, "approval-demo", MEDIUM)  # no principal: the key `dev`
    assert run["principal"] == {"id": "dev", "roles": [], "claims": {}}
    await wait_for(demo, run["id"], ("waiting_approval",))
    (approval,) = await pending(demo, run["id"])
    assert (await decide(platform, "ab-dev-key-0001", approval["id"], decision="approve")).status_code == 403  # dev started it
    assert (await decide(platform, "ab-fin2-key", approval["id"], decision="approve")).status_code == 200


async def test_a_two_approver_rule_needs_two_distinct_approvers(platform: Any, demo: httpx.AsyncClient, tools_server: Any) -> None:
    run = await start_run(demo, "approval-demo", LARGE, principal=CARE)
    await wait_for(demo, run["id"], ("waiting_approval",))
    (approval,) = await pending(demo, run["id"])
    assert approval["approvals_required"] == 2 and approval["roles"] == ["finance_lead", "cfo"]
    first = await decide(platform, "ab-fin2-key", approval["id"], decision="approve")
    assert first.status_code == 200 and first.json()["status"] == "pending" and first.json()["decided_by"] == ["fin2"]
    twice = await decide(platform, "ab-fin2-key", approval["id"], decision="approve")
    assert twice.status_code == 409 and twice.json()["error"]["code"] == "ALREADY_DECIDED"  # the same approver counts once
    assert (await demo.get(f"/v1/approvals/{approval['id']}")).json()["decided_by"] == ["fin2"]
    assert (await demo.get(f"/v1/runs/{run['id']}")).json()["status"] == "waiting_approval"
    second = await decide(platform, "ab-cfo-key", approval["id"], decision="approve")
    assert second.json()["status"] == "approved" and second.json()["decided_by"] == ["fin2", "cfo1"]
    done = await wait_for(demo, run["id"])
    assert done["status"] == "succeeded" and len(tools_server.refunds) == 1 and tools_server.refunds[0]["amount"] == 62000


async def test_edit_changes_the_payload_used_downstream(platform: Any, demo: httpx.AsyncClient, tools_server: Any) -> None:
    run = await start_run(demo, "approval-demo", MEDIUM, principal=CARE)
    await wait_for(demo, run["id"], ("waiting_approval",))
    (approval,) = await pending(demo, run["id"])
    forbidden_field = await decide(platform, "ab-fin2-key", approval["id"], decision="edit", edits={"order_id": "O-9"})
    assert forbidden_field.status_code == 422 and forbidden_field.json()["error"]["code"] == "INVALID_EDIT"
    assert (await decide(platform, "ab-care-key", approval["id"], decision="edit", edits={"amount": 100})).status_code == 403
    assert (await decide(platform, "ab-fin2-key", approval["id"], decision="edit")).status_code == 422  # edits are required
    edited = await decide(platform, "ab-fin2-key", approval["id"], decision="edit", edits={"amount": 3000}, comment="partial refund")
    assert edited.status_code == 200 and edited.json()["status"] == "edited"
    assert edited.json()["decided_payload"] == {"amount": 3000} and edited.json()["payload"] == {"amount": 3000}
    done = await wait_for(demo, run["id"])
    assert done["status"] == "succeeded" and tools_server.refunds[0]["amount"] == 3000


async def test_an_edit_is_checked_against_the_policy_again(platform: Any, demo: httpx.AsyncClient) -> None:
    run = await start_run(demo, "approval-demo", MEDIUM, principal=CARE)
    await wait_for(demo, run["id"], ("waiting_approval",))
    (approval,) = await pending(demo, run["id"])
    edited = await decide(platform, "ab-cfo-key", approval["id"], decision="edit", edits={"amount": 70000})
    body = edited.json()
    assert edited.status_code == 200 and body["status"] == "pending"
    assert body["approvals_required"] == 2 and body["roles"] == ["finance_lead", "cfo"] and body["payload"] == {"amount": 70000}
    assert (await decide(platform, "ab-fin2-key", approval["id"], decision="approve")).json()["status"] == "edited"  # cfo1's edit counted as one approval


async def test_a_rejection_follows_on_reject(platform: Any, demo: httpx.AsyncClient, tools_server: Any) -> None:
    run = await start_run(demo, "approval-demo", MEDIUM, principal=CARE)
    await wait_for(demo, run["id"], ("waiting_approval",))
    (approval,) = await pending(demo, run["id"])
    assert (await decide(platform, "ab-care-key", approval["id"], decision="reject")).status_code == 403
    rejected = await decide(platform, "ab-fin2-key", approval["id"], decision="reject", comment="not eligible")
    assert rejected.json()["status"] == "rejected" and rejected.json()["decision_comment"] == "not eligible"
    done = await wait_for(demo, run["id"])
    assert done["status"] == "succeeded" and done["output"] == {"status": "rejected"} and tools_server.refunds == []
    steps = (await demo.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
    assert [s["step_id"] for s in steps][-2:] == ["approve", "done_rejected"]


async def test_an_expired_approval_rejects(platform: Any, api: httpx.AsyncClient, tools_server: Any, example_agent: Any) -> None:
    from conftest import register_example_tools

    await register_example_tools(api, tools_server.url)
    doc = copy.deepcopy(example_agent("approval-demo"))
    for rule in next(x for x in doc["spec"]["workflow"]["steps"] if x["id"] == "approve")["policy"]["rules"]:
        rule["require"]["expires_in_s"] = 1
    await create_agent(api, doc)
    run = await start_run(api, "approval-demo", MEDIUM, principal=CARE)
    await wait_for(api, run["id"], ("waiting_approval",))
    (approval,) = await pending(api, run["id"])
    assert await expire_due(platform.ctx) == 0  # not yet
    await asyncio.sleep(1.2)
    late = await decide(platform, "ab-fin2-key", approval["id"], decision="approve")
    assert late.status_code == 409 and late.json()["error"]["code"] == "ALREADY_DECIDED"
    done = await wait_for(api, run["id"])
    assert done["status"] == "succeeded" and done["output"] == {"status": "rejected"}
    assert (await api.get(f"/v1/approvals/{approval['id']}")).json()["status"] == "expired"
    assert tools_server.refunds == []


async def test_the_sweep_expires_approvals(platform: Any, api: httpx.AsyncClient, tools_server: Any, example_agent: Any) -> None:
    from conftest import register_example_tools

    await register_example_tools(api, tools_server.url)
    doc = copy.deepcopy(example_agent("approval-demo"))
    for rule in next(x for x in doc["spec"]["workflow"]["steps"] if x["id"] == "approve")["policy"]["rules"]:
        rule["require"]["expires_in_s"] = 1
    await create_agent(api, doc)
    run = await start_run(api, "approval-demo", MEDIUM, principal=CARE)
    await wait_for(api, run["id"], ("waiting_approval",))
    await asyncio.sleep(1.2)
    assert await expire_due(platform.ctx) == 1
    done = await wait_for(api, run["id"])
    assert done["output"] == {"status": "rejected"}


async def test_listing_and_filters(platform: Any, demo: httpx.AsyncClient) -> None:
    a = await start_run(demo, "approval-demo", MEDIUM, principal=CARE)
    b = await start_run(demo, "approval-demo", LARGE, principal=CARE)
    for run in (a, b):
        await wait_for(demo, run["id"], ("waiting_approval",))
    data = (await demo.get("/v1/approvals", params={"status": "pending"})).json()["data"]
    assert {x["run_id"] for x in data} == {a["id"], b["id"]}
    assert [x["run_id"] for x in (await demo.get("/v1/approvals", params={"run_id": a["id"]})).json()["data"]] == [a["id"]]
    assert len((await demo.get("/v1/approvals", params={"agent_id": "approval-demo"})).json()["data"]) == 2
    assert (await demo.get("/v1/approvals", params={"agent_id": "other"})).json()["data"] == []
    page = (await demo.get("/v1/approvals", params={"limit": 1})).json()
    assert len(page["data"]) == 1 and page["next_cursor"]
    assert (await demo.get("/v1/approvals/apr_nope")).status_code == 404
    _ = platform


async def test_cancelling_a_waiting_run_closes_its_approvals(demo: httpx.AsyncClient) -> None:
    run = await start_run(demo, "approval-demo", MEDIUM, principal=CARE)
    await wait_for(demo, run["id"], ("waiting_approval",))
    cancelled = await demo.post(f"/v1/runs/{run['id']}/cancel")
    assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelled"
    assert (await demo.get("/v1/approvals", params={"run_id": run["id"]})).json()["data"][0]["status"] == "rejected"
    assert (await demo.post(f"/v1/runs/{run['id']}/cancel")).status_code == 409


async def test_the_webhook_is_signed(make_platform: Any, tools_server: Any, example_agent: Any) -> None:
    received: list[tuple[bytes, str]] = []
    hook = FastAPI()

    @hook.post("/hook")
    async def endpoint(request: Request) -> dict[str, str]:
        received.append((await request.body(), request.headers.get("x-signature", "")))
        return {"ok": "yes"}

    server = ServerThread(hook).start()
    try:
        p = await make_platform(approval_webhook_url=f"{server.url}/hook", approval_webhook_secret="hook-secret")
        async with p.client() as api:
            from conftest import register_example_tools

            await register_example_tools(api, tools_server.url)
            await create_agent(api, example_agent("approval-demo"))
            run = await start_run(api, "approval-demo", MEDIUM, principal=CARE)
            await wait_for(api, run["id"], ("waiting_approval",))
            for _ in range(50):
                if received:
                    break
                await asyncio.sleep(0.1)
        body, signature = received[0]
        assert signature == hmac.new(b"hook-secret", body, hashlib.sha256).hexdigest()
        event = json.loads(body)
        assert event["event"] == "approval.requested" and event["approval"]["run_id"] == run["id"]
        assert set(event["approval"]) >= {"id", "run_id", "agent_id", "title", "summary", "payload", "editable", "approvals_required", "roles", "expires_at"}
    finally:
        server.stop()


async def test_the_background_sweep_expires_approvals_by_itself(make_platform: Any, tools_server: Any, example_agent: Any) -> None:
    from conftest import register_example_tools

    p = await make_platform(approval_sweep_interval_s=0.5)
    async with p.client() as api:
        await register_example_tools(api, tools_server.url)
        doc = copy.deepcopy(example_agent("approval-demo"))
        for rule in next(x for x in doc["spec"]["workflow"]["steps"] if x["id"] == "approve")["policy"]["rules"]:
            rule["require"]["expires_in_s"] = 1
        await create_agent(api, doc)
        run = await start_run(api, "approval-demo", MEDIUM, principal=CARE)
        done = await wait_for(api, run["id"], timeout=20)  # nobody calls expire_due: the sweep does
        assert done["status"] == "succeeded" and done["output"] == {"status": "rejected"}
        assert (await api.get("/v1/approvals", params={"run_id": run["id"]})).json()["data"][0]["status"] == "expired"


async def test_an_edit_that_cannot_be_used_is_a_422_and_leaves_the_approval_pending(platform: Any, demo: httpx.AsyncClient, tools_server: Any) -> None:
    run = await start_run(demo, "approval-demo", MEDIUM, principal=CARE)
    await wait_for(demo, run["id"], ("waiting_approval",))
    (approval,) = await pending(demo, run["id"])
    bad: list[dict[str, Any]] = [
        {"amount": "abc"},
        {"amount": "100"},
        {"amount": None},
        {"amount": {"a": 1}},
        {"amount": [1]},
        {"amount.x": 1},
        {"amount": True},
        {"amount": 0},
        {"amount": -5},
    ]
    for edits in bad:
        r = await decide(platform, "ab-fin2-key", approval["id"], decision="edit", edits=edits)
        assert r.status_code == 422, (edits, r.text)
        assert r.json()["error"]["code"] in ("INVALID_EDIT", "VALIDATION_ERROR"), r.text
    (still,) = await pending(demo, run["id"])
    assert still["payload"] == {"amount": 8400} and still["decisions"] == []
    assert tools_server.refunds == []
    ok = await decide(platform, "ab-fin2-key", approval["id"], decision="edit", edits={"amount": 4000})
    assert ok.status_code == 200 and ok.json()["status"] == "edited" and ok.json()["decided_payload"] == {"amount": 4000}
    done = await wait_for(demo, run["id"])
    assert done["status"] == "succeeded" and tools_server.refunds[-1]["amount"] == 4000


async def test_the_same_approver_cannot_approve_twice(platform: Any, demo: httpx.AsyncClient) -> None:
    run = await start_run(demo, "approval-demo", LARGE, principal=CARE)
    await wait_for(demo, run["id"], ("waiting_approval",))
    (approval,) = await pending(demo, run["id"])
    assert (await decide(platform, "ab-fin2-key", approval["id"], decision="approve")).status_code == 200
    again = await decide(platform, "ab-fin2-key", approval["id"], decision="approve")
    assert again.status_code == 409 and again.json()["error"]["code"] == "ALREADY_DECIDED"
    shown = (await demo.get(f"/v1/approvals/{approval['id']}")).json()
    assert [d["approver"] for d in shown["decisions"]] == ["fin2"] and shown["status"] == "pending"
    assert (await decide(platform, "ab-cfo-key", approval["id"], decision="approve")).json()["status"] == "approved"


async def test_decided_by_names_every_approver_who_decided_including_a_rejection(platform: Any, demo: httpx.AsyncClient) -> None:
    single = await start_run(demo, "approval-demo", MEDIUM, principal=CARE)
    await wait_for(demo, single["id"], ("waiting_approval",))
    (first,) = await pending(demo, single["id"])
    rejected = await decide(platform, "ab-fin2-key", first["id"], decision="reject", comment="no")
    assert rejected.json()["status"] == "rejected" and rejected.json()["decided_by"] == ["fin2"]

    pair = await start_run(demo, "approval-demo", LARGE, principal=CARE)
    await wait_for(demo, pair["id"], ("waiting_approval",))
    (second,) = await pending(demo, pair["id"])
    assert (await decide(platform, "ab-fin2-key", second["id"], decision="approve")).status_code == 200
    final = await decide(platform, "ab-cfo-key", second["id"], decision="reject")
    assert final.json()["status"] == "rejected" and final.json()["decided_by"] == ["fin2", "cfo1"]
