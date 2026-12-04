"""Authentication, spec agents, versions and validation over the HTTP API."""

from __future__ import annotations

import copy
from typing import Any

import httpx
import yaml

from conftest import REPO, create_agent, register_example_tools, start_run, wait_for


def minimal(agent_id: str = "mini-agent", **spec: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "model": "default",
        "tools": [],
        "workflow": {"start": "ask", "steps": [{"id": "ask", "type": "llm", "prompt": "Say hi to {{ input.name }}", "next": "done"}, {"id": "done", "type": "end", "output": {"text": "{{ steps.ask.output.text }}"}}]},
    }
    body.update(spec)
    return {"apiVersion": "atliq.agentbuilder/v1", "kind": "Agent", "metadata": {"id": agent_id, "name": "Mini agent", "description": "d"}, "spec": body}


async def test_requests_need_credentials(platform: Any) -> None:
    async with platform.client(None) as anon:
        r = await anon.get("/v1/agents")
        assert r.status_code == 401 and r.json()["error"]["code"] == "UNAUTHORIZED"
        assert r.headers["x-request-id"].startswith("req_")
        assert r.json()["error"]["request_id"] == r.headers["x-request-id"]
        assert (await anon.get("/health")).status_code == 200
    async with platform.client("not-a-key") as bad:
        assert (await bad.get("/v1/agents")).status_code == 401


async def test_health_and_version(api: httpx.AsyncClient) -> None:
    assert (await api.get("/health")).json() == {"status": "ok", "version": "1.0.0"}
    v = (await api.get("/v1/version")).json()
    assert v["version"] == "1.0.0" and v["sdk_version"] == "1.0.0" and v["mcp_revisions"] == ["2026-07-28", "2025-11-25"]


async def test_console_session_authorizes_the_api(platform: Any) -> None:
    async with platform.client(None) as c:
        assert (await c.post("/auth/login", json={"user": "admin", "password": "wrong"})).status_code == 401
        r = await c.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})
        assert r.status_code == 200 and r.json() == {"user": "admin", "roles": ["ops", "finance_lead"]}
        cookie = r.headers["set-cookie"]
        assert "HttpOnly" in cookie and "SameSite=strict" in cookie
        assert (await c.get("/auth/me")).json() == {"user": "admin", "roles": ["ops", "finance_lead"]}
        assert (await c.get("/v1/agents")).status_code == 200
        assert (await c.post("/auth/logout")).status_code == 204
        c.cookies.clear()
        assert (await c.get("/auth/me")).status_code == 401


async def test_a_forged_session_cookie_is_refused(platform: Any) -> None:
    async with platform.client(None) as c:
        c.cookies.set("atliq_session", "eyJ1c2VyIjoiYWRtaW4iLCJleHAiOjk5OTk5OTk5OTl9.AAAA")
        assert (await c.get("/v1/agents")).status_code == 401


async def test_create_from_json_and_yaml(api: httpx.AsyncClient, example_agent: Any) -> None:
    created = await create_agent(api, minimal())
    assert created["id"] == "mini-agent" and created["live_version"] == 1 and created["source"] == "spec"
    assert created["definition"]["metadata"]["id"] == "mini-agent"
    text = (REPO / "examples" / "agents" / "triage.yaml").read_text(encoding="utf-8")
    r = await api.post("/v1/agents", content=text, headers={"Content-Type": "application/yaml"})
    assert r.status_code == 201, r.text
    assert (await api.post("/v1/agents", content=text, headers={"Content-Type": "application/yaml"})).status_code == 409


async def test_list_get_and_pagination(api: httpx.AsyncClient) -> None:
    for name in ("agent-a", "agent-b", "agent-c"):
        await create_agent(api, minimal(name))
    page = (await api.get("/v1/agents", params={"limit": 2})).json()
    assert [a["id"] for a in page["data"]] == ["agent-a", "agent-b"] and page["next_cursor"]
    rest = (await api.get("/v1/agents", params={"limit": 2, "cursor": page["next_cursor"]})).json()
    assert [a["id"] for a in rest["data"]] == ["agent-c"] and rest["next_cursor"] is None
    assert (await api.get("/v1/agents", params={"limit": 500})).status_code == 422
    one = (await api.get("/v1/agents/agent-a")).json()
    assert one["definition"]["spec"]["workflow"]["start"] == "ask"
    missing = await api.get("/v1/agents/nope")
    assert missing.status_code == 404 and missing.json()["error"]["code"] == "AGENT_NOT_FOUND"


async def test_saving_publishes_immediately_and_versions_roll_back(api: httpx.AsyncClient) -> None:
    await create_agent(api, minimal())
    v2 = minimal(instructions="Be brief.")
    r = await api.put("/v1/agents/mini-agent", json=v2, params={"note": "shorter"})
    assert r.status_code == 200 and r.json()["live_version"] == 2
    versions = (await api.get("/v1/agents/mini-agent/versions")).json()["data"]
    assert [v["version"] for v in versions] == [2, 1] and versions[0]["note"] == "shorter" and versions[0]["live"] is True
    assert versions[0]["created_by"] == "dev"
    assert (await api.get("/v1/agents/mini-agent/versions/1")).json()["definition"]["spec"].get("instructions") is None
    back = await api.post("/v1/agents/mini-agent/rollback", json={"version": 1})
    assert back.status_code == 200 and back.json()["live_version"] == 3
    assert "instructions" not in back.json()["definition"]["spec"]
    assert (await api.post("/v1/agents/mini-agent/rollback", json={"version": 9})).status_code == 404
    run = await start_run(api, "mini-agent", {"name": "Asha"})
    assert run["version"] == 3


async def test_put_must_keep_the_id(api: httpx.AsyncClient) -> None:
    await create_agent(api, minimal())
    r = await api.put("/v1/agents/mini-agent", json=minimal("other-agent"))
    assert r.status_code == 422 and r.json()["error"]["details"][0]["path"] == "metadata.id"


async def test_delete_is_soft_and_the_id_can_be_reused(api: httpx.AsyncClient) -> None:
    await create_agent(api, minimal())
    run = await start_run(api, "mini-agent", {"name": "A"})
    await wait_for(api, run["id"])
    assert (await api.delete("/v1/agents/mini-agent")).status_code == 204
    assert (await api.get("/v1/agents/mini-agent")).status_code == 404
    assert (await api.get("/v1/agents")).json()["data"] == []
    assert (await api.get(f"/v1/runs/{run['id']}")).status_code == 200  # history stays
    again = await create_agent(api, minimal())
    assert again["live_version"] == 2


async def test_validate_reports_problems_with_paths(api: httpx.AsyncClient) -> None:
    bad = minimal()
    bad["spec"]["workflow"]["steps"][0]["next"] = "missing"
    bad["spec"]["workflow"]["steps"][0]["prompt"] = "Hi {{ nonsense.x }}"
    r = await api.post("/v1/agents/validate", json=bad)
    assert r.status_code == 200
    report = r.json()
    assert report["valid"] is False
    paths = {e["path"] for e in report["errors"]}
    assert "spec.workflow.steps[0].next" in paths and "spec.workflow.steps[0].prompt" in paths
    ok = (await api.post("/v1/agents/validate", json=minimal())).json()
    assert ok["valid"] is True and ok["errors"] == []


async def test_invalid_documents_are_refused_with_422_and_paths(api: httpx.AsyncClient) -> None:
    bad = minimal()
    bad["spec"]["workflow"]["start"] = "nowhere"
    r = await api.post("/v1/agents", json=bad)
    body = r.json()["error"]
    assert r.status_code == 422 and body["code"] == "VALIDATION_ERROR"
    assert body["details"][0]["path"] == "spec.workflow.start" and body["request_id"]
    assert (await api.post("/v1/agents", content="{ not json", headers={"Content-Type": "application/json"})).status_code == 422
    assert (await api.post("/v1/agents", content="- a\n- list\n", headers={"Content-Type": "application/yaml"})).json()["error"]["code"] == "INVALID_DOCUMENT"
    assert (await api.get("/v1/agents/nope")).status_code == 404
    assert (await api.get("/v1/agents")).json()["data"] == []  # nothing was saved


async def test_unknown_tools_aliases_and_connectors(api: httpx.AsyncClient) -> None:
    r = await api.post("/v1/agents", json=minimal(tools=["ghost"]))
    assert r.status_code == 422 and any(d["path"] == "spec.tools[0]" for d in r.json()["error"]["details"])
    r = await api.post("/v1/agents", json=minimal(model="gpt-ultra"))
    assert r.status_code == 422 and r.json()["error"]["details"][0]["path"] == "spec.model"
    r = await api.post("/v1/agents", json=minimal(tools=[{"toolkit": "crm", "config": {}}]))
    assert r.status_code == 422 and r.json()["error"]["code"] == "CONNECTOR_NOT_AVAILABLE"
    r = await api.post("/v1/agents", json=minimal(tools=["mcp://tools:8810/mcp"]))
    assert r.status_code == 422 and r.json()["error"]["details"][0]["code"] == "UNKNOWN_TOOL"


async def test_forwarding_tools_need_a_signing_key(make_platform: Any) -> None:
    p = await make_platform(principal_signing_key="")
    async with p.client() as api:
        tool = {
            "name": "who_am_i",
            "type": "rest",
            "config": {"method": "GET", "url": "http://localhost:9/x", "forward_principal": True},
        }
        assert (await api.post("/v1/tools", json=tool)).status_code == 201
        doc = minimal(tools=["who_am_i"])
        r = await api.post("/v1/agents", json=doc)
        assert r.status_code == 422 and r.json()["error"]["code"] == "PRINCIPAL_SIGNER_REQUIRED"


async def test_all_example_agents_validate_and_save(api: httpx.AsyncClient, example_agent: Any) -> None:
    await register_example_tools(api, "http://localhost:8810")
    knowledge = {
        "name": "search_knowledge",
        "type": "knowledge",
        "config": {"base_url": "http://localhost:8701", "api_key_secret": "rag_key", "collection": "handbook"},
    }
    assert (await api.post("/v1/tools", json=knowledge)).status_code == 201
    for name in ("faq-bot", "approval-demo", "triage"):
        doc = example_agent(name)
        report = (await api.post("/v1/agents/validate", json=doc)).json()
        assert report["valid"], (name, report)
        await create_agent(api, doc)
    listing = (await api.get("/v1/agents")).json()["data"]
    assert [a["id"] for a in listing] == ["faq-bot", "triage", "approval-demo"]  # by name


async def test_run_input_is_validated_at_creation(api: httpx.AsyncClient) -> None:
    doc = minimal(input_schema={"type": "object", "required": ["name"], "properties": {"name": {"type": "string"}}})
    await create_agent(api, doc)
    r = await api.post("/v1/agents/mini-agent/runs", json={"input": {"name": 5}})
    assert r.status_code == 422 and r.json()["error"]["details"][0]["path"] == "input.name"
    r = await api.post("/v1/agents/mini-agent/runs", json={})
    assert r.status_code == 422


async def test_request_validation_errors_use_the_envelope(api: httpx.AsyncClient) -> None:
    r = await api.get("/v1/runs", params={"status": "bogus"})
    assert r.status_code == 422 and r.json()["error"]["code"] == "VALIDATION_ERROR"
    r = await api.get("/v1/no/such/route")
    assert r.status_code == 404 and r.json()["error"]["code"] == "NOT_FOUND"
    _ = copy
    _ = yaml
