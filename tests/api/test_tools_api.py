"""Tools, secrets and MCP discovery over the HTTP API."""

from __future__ import annotations

from typing import Any

import httpx
from test_agents_api import minimal

from conftest import create_agent, register_example_tools, wait_for

REST = {"name": "echo", "type": "rest", "config": {"method": "GET", "url": "http://localhost:9/echo"}}


async def test_tool_crud(api: httpx.AsyncClient) -> None:
    r = await api.post("/v1/tools", json={**REST, "description": "Echo"})
    assert r.status_code == 201
    tool = r.json()
    assert tool["id"].startswith("tool_") and tool["type"] == "rest" and tool["discovered"] is None
    assert (await api.post("/v1/tools", json=REST)).status_code == 409
    assert (await api.get("/v1/tools/echo")).json()["id"] == tool["id"]
    assert [t["name"] for t in (await api.get("/v1/tools")).json()["data"]] == ["echo"]
    updated = await api.put("/v1/tools/echo", json={"config": {"method": "POST", "url": "http://localhost:9/echo", "timeout_s": 5}})
    assert updated.status_code == 200 and updated.json()["config"]["method"] == "POST" and updated.json()["config"]["timeout_s"] == 5
    assert (await api.put("/v1/tools/echo", json={"name": "renamed", "config": REST["config"]})).status_code == 422
    assert (await api.delete("/v1/tools/echo")).status_code == 204
    assert (await api.get("/v1/tools/echo")).json()["error"]["code"] == "TOOL_NOT_FOUND"


async def test_tool_configuration_is_validated_with_paths(api: httpx.AsyncClient) -> None:
    cases: list[tuple[dict[str, Any], str]] = [
        ({"method": "GET"}, "config.url"),
        ({"method": "GET", "url": "http://x/{{ args.a"}, "config.url"),
        ({"method": "GET", "url": "http://x", "retry": {"max_attempts": 0}}, "config.retry.max_attempts"),
        ({"method": "GET", "url": "http://x", "side_effects": "sometimes"}, "config.side_effects"),
        ({"method": "GET", "url": "http://x", "approval": {"rules": [{"when": "{{ ( }}", "require": {}}]}}, "config.approval"),
        ({"method": "GET", "url": "http://x", "surprise": 1}, "config.surprise"),
    ]
    for config, path in cases:
        r = await api.post("/v1/tools", json={"name": "bad", "type": "rest", "config": config})
        assert r.status_code == 422, (config, r.text)
        assert any(d["path"].startswith(path) for d in r.json()["error"]["details"]), (path, r.json())
    r = await api.post("/v1/tools", json={"name": "bad name", "type": "rest", "config": {"url": "http://x"}})
    assert r.status_code == 422
    r = await api.post("/v1/tools", json={"name": "k", "type": "knowledge", "config": {"base_url": "http://x", "api_key_secret": "s", "collection": "c", "forward_principal": True}})
    assert r.status_code == 422 and r.json()["error"]["details"][0]["path"] == "config.forward_principal"


async def test_registry_settings_are_kept(api: httpx.AsyncClient) -> None:
    config = {
        "method": "POST",
        "url": "http://x/refund",
        "side_effects": "write",
        "idempotent": True,
        "retry": {"max_attempts": 3, "backoff_s": 0.1, "retry_on": ["Http5xx"]},
        "approval": {"rules": [{"when": "{{ args.amount > 100 }}", "require": {"roles": ["finance_lead"]}}], "default": "allow"},
        "timeout_s": 10,
        "forward_principal": True,
    }
    r = await api.post("/v1/tools", json={"name": "refund", "type": "rest", "config": config})
    assert r.status_code == 201, r.text
    stored = r.json()["config"]
    for key in ("side_effects", "idempotent", "retry", "approval", "timeout_s", "forward_principal"):
        assert stored[key] == config[key]


async def test_secrets_are_write_only(platform: Any, api: httpx.AsyncClient, tools_server: Any) -> None:
    put = await api.put("/v1/secrets/crm_token", json={"value": "s3cr3t-value-123456"})
    assert put.status_code == 200 and set(put.json()) == {"name", "created_at", "updated_at"}
    listing = (await api.get("/v1/secrets")).json()["data"]
    assert [s["name"] for s in listing] == ["crm_token"]
    assert "s3cr3t" not in (await api.get("/v1/secrets")).text and "s3cr3t" not in put.text
    tool = {
        "name": "get_time",
        "type": "rest",
        "config": {"method": "GET", "url": f"{tools_server.url}/tools/get_time", "headers": {"Authorization": "Bearer {{ secrets.crm_token }}"}},
    }
    created = await api.post("/v1/tools", json=tool)
    assert created.status_code == 201 and "s3cr3t" not in created.text
    assert "{{ secrets.crm_token }}" in created.text
    result = (await api.post("/v1/tools/get_time/test", json={"args": {}})).json()
    assert result["ok"] is True and "time" in result["result"]
    assert tools_server.calls[-1]["headers"]["authorization"] == "Bearer s3cr3t-value-123456"  # the tool server did get it
    assert "s3cr3t" not in (await api.get("/v1/tools/get_time")).text
    assert (await api.delete("/v1/secrets/crm_token")).status_code == 204
    assert (await api.delete("/v1/secrets/crm_token")).status_code == 404
    assert (await api.put("/v1/secrets/bad-name", json={"value": "x"})).status_code == 422


async def test_the_test_endpoint_calls_a_tool_once(api: httpx.AsyncClient, tools_server: Any) -> None:
    await register_example_tools(api, tools_server.url)
    added = (await api.post("/v1/tools/add/test", json={"args": {"a": 2, "b": 3}})).json()
    assert added == {"ok": True, "result": {"sum": 5.0}, "error": None, "latency_ms": added["latency_ms"], "attempts": 1}
    bad = (await api.post("/v1/tools/add/test", json={"args": {"a": "x"}})).json()
    assert bad["ok"] is False and "invalid arguments" in bad["error"]
    missing = (await api.post("/v1/tools/lookup_order/test", json={"args": {"order_id": "O-0"}})).json()
    assert missing["ok"] is False and "404" in missing["error"]
    assert (await api.post("/v1/tools/ghost/test", json={"args": {}})).status_code == 404


async def test_a_tool_in_use_cannot_be_deleted(api: httpx.AsyncClient, tools_server: Any) -> None:
    await register_example_tools(api, tools_server.url)
    doc = minimal(tools=["add"])
    doc["spec"]["workflow"] = {"start": "sum", "steps": [{"id": "sum", "type": "tool", "tool": "add", "args": {"a": 1, "b": 2}, "next": "done"}, {"id": "done", "type": "end", "output": "{{ steps.sum.output }}"}]}
    await create_agent(api, doc)
    r = await api.delete("/v1/tools/add")
    assert r.status_code == 409 and r.json()["error"]["code"] == "TOOL_IN_USE"
    run = (await api.post("/v1/agents/mini-agent/runs", json={"input": {}, "wait": 10})).json()
    assert run["status"] == "succeeded" and run["output"] == {"sum": 3.0}
    _ = wait_for


async def test_mcp_discovery_and_calls(api: httpx.AsyncClient, tools_server: Any) -> None:
    r = await api.post("/v1/tools", json={"name": "ext", "type": "mcp", "config": {"url": f"{tools_server.url}/mcp"}})
    assert r.status_code == 201, r.text
    names = sorted(d["name"] for d in r.json()["discovered"])
    assert names == ["add", "get_time", "issue_refund", "lookup_order"]
    one = await api.post("/v1/tools", json={"name": "ext-add", "type": "mcp", "config": {"url": f"{tools_server.url}/mcp", "tool": "add"}})
    assert one.status_code == 201
    bad = await api.post("/v1/tools", json={"name": "ext-no", "type": "mcp", "config": {"url": f"{tools_server.url}/mcp", "tool": "ghost"}})
    assert bad.status_code == 422 and bad.json()["error"]["code"] == "UNKNOWN_MCP_TOOL"
    down = await api.post("/v1/tools", json={"name": "ext-down", "type": "mcp", "config": {"url": "http://127.0.0.1:9/mcp"}})
    assert down.status_code == 502 and down.json()["error"]["code"] == "MCP_DISCOVERY_FAILED"
    called = (await api.post("/v1/tools/ext-add/test", json={"args": {"a": 1, "b": 2}})).json()
    assert called["ok"] and called["result"] == {"sum": 3.0}
    group = await api.post("/v1/tools/ext/test", json={"args": {"a": 1, "b": 2}})
    assert group.status_code == 422
    group_ok = (await api.post("/v1/tools/ext/test", json={"args": {"a": 4, "b": 5}, "tool": "add"})).json()
    assert group_ok["result"] == {"sum": 9.0}
    refreshed = await api.post("/v1/tools/ext/refresh")
    assert refreshed.status_code == 200 and len(refreshed.json()["discovered"]) == 4
    assert (await api.post("/v1/tools/ext-add/test", json={"args": {"a": 1, "b": 2}})).json()["ok"]
    mcp_call = [c for c in tools_server.calls if c["protocol"] == "mcp"][-1]
    assert mcp_call["meta"]["atliq/run-id"].startswith("test_")
