"""Durability: a restart loses nothing. Two applications on one database stand in for a service that restarts."""

from __future__ import annotations

import asyncio
import contextlib
import os
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx
from atliq.agents.idempotency import derive_idempotency_key

from atliq_agentbuilder.config import Settings
from atliq_agentbuilder.main import create_app
from conftest import Platform, create_agent, register_example_tools, start_run, wait_for

CARE = {"id": "care-1", "roles": ["care"]}


@contextlib.asynccontextmanager
async def running(settings: Settings, **kwargs: Any) -> AsyncIterator[Platform]:
    app = create_app(settings, **kwargs)
    async with app.router.lifespan_context(app):
        yield Platform(app, settings)


async def test_a_run_waiting_for_approval_survives_a_restart(make_settings: Callable[..., Settings], database_url: str, tools_server: Any, example_agent: Any) -> None:
    from conftest import reset_database

    reset_database(database_url)
    settings = make_settings()
    async with running(settings) as first, first.client() as api:
        await register_example_tools(api, tools_server.url)
        await create_agent(api, example_agent("approval-demo"))
        run = await start_run(api, "approval-demo", {"order_id": "O-1042", "message": "refund"}, principal=CARE)
        await wait_for(api, run["id"], ("waiting_approval",))
    async with running(settings) as second, second.client("ab-fin2-key") as api:
        assert (await api.get(f"/v1/runs/{run['id']}")).json()["status"] == "waiting_approval"
        (approval,) = (await api.get("/v1/approvals", params={"status": "pending"})).json()["data"]
        assert tools_server.refunds == []
        assert (await api.post(f"/v1/approvals/{approval['id']}/decision", json={"decision": "approve"})).status_code == 200
        done = await wait_for(api, run["id"])
        assert done["status"] == "succeeded" and len(tools_server.refunds) == 1
        events = (await api.get(f"/v1/runs/{run['id']}/events")).text
        assert events.count("event: step.started") == 6  # no step started twice


async def test_a_restart_during_a_tool_step_runs_only_that_step_again_with_the_same_key(
    make_settings: Callable[..., Settings], database_url: str, tools_server: Any, example_agent: Any
) -> None:
    from conftest import reset_database

    reset_database(database_url)
    settings = make_settings()
    os.environ["ISSUE_REFUND_DELAY_S"] = "1.5"
    async with running(settings) as first, first.client() as api:
        await register_example_tools(api, tools_server.url)
        await create_agent(api, example_agent("approval-demo"))
        run = await start_run(api, "approval-demo", {"order_id": "O-1001", "message": "refund"}, principal=CARE)
        for _ in range(200):
            if any(c["tool"] == "issue_refund" for c in tools_server.calls):
                break
            await asyncio.sleep(0.02)
        assert any(c["tool"] == "issue_refund" for c in tools_server.calls)
        # leaving the block stops the service while the refund call is in flight
    async with running(settings) as second, second.client() as api:
        done = await wait_for(api, run["id"], timeout=30)
        assert done["status"] == "succeeded", done
        key = derive_idempotency_key(run["id"], "refund", "step:refund")
        refund_calls = [c for c in tools_server.calls if c["tool"] == "issue_refund"]
        assert len(refund_calls) == 2 and {c["headers"]["idempotency-key"] for c in refund_calls} == {key}
        assert len(tools_server.refunds) == 1 and done["output"]["refund"]["refund_id"] == tools_server.refunds[0]["refund_id"]
        assert len([c for c in tools_server.calls if c["tool"] == "lookup_order"]) == 1  # finished calls are not repeated
        steps = (await api.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
        refund_rows = [s for s in steps if s["step_id"] == "refund"]
        assert [r["status"] for r in refund_rows] == ["failed", "succeeded"] and refund_rows[0]["error"]["code"] == "INTERRUPTED"
        assert [s["status"] for s in steps if s["step_id"] != "refund"] == ["succeeded"] * 5
        assert refund_rows[0]["tool_calls"][0]["error"]["code"] == "INTERRUPTED"


async def test_queued_runs_are_picked_up_after_a_restart(make_settings: Callable[..., Settings], database_url: str, example_agent: Any) -> None:
    from conftest import reset_database

    reset_database(database_url)
    settings = make_settings()
    async with running(settings, start_workers=False) as idle, idle.client() as api:
        await create_agent(api, example_agent("triage"))
        run = await start_run(api, "triage", {"message": "hello"})
        await asyncio.sleep(0.5)
        assert (await api.get(f"/v1/runs/{run['id']}")).json()["status"] == "queued"
    async with running(settings) as worker, worker.client() as api:
        assert (await wait_for(api, run["id"]))["status"] == "succeeded"
    _ = httpx
