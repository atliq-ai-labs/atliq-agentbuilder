"""Retries, idempotency keys, MCP, principal forwarding and secrets, observed on a real HTTP tool server."""

from __future__ import annotations

import json
import os
from typing import Any

import httpx
from atliq.agents.idempotency import derive_idempotency_key

from conftest import create_agent, register_example_tools, sample_agent, start_run

RETRY = {"max_attempts": 3, "backoff_s": 0, "retry_on": ["Timeout", "ConnectionFailed", "Http5xx", "Http429"]}


async def tool_agent(api: httpx.AsyncClient, agent_id: str, tool: str, args: dict[str, Any] | None = None, **step: Any) -> None:
    doc = sample_agent(
        agent_id,
        [{"id": "call", "type": "tool", "tool": tool, "args": args or {}, "next": "done", **step}, {"id": "done", "type": "end", "output": "{{ steps.call.output }}"}],
        tools=[tool],
    )
    await create_agent(api, doc)


async def register(api: httpx.AsyncClient, name: str, url: str, **config: Any) -> None:
    body = {"name": name, "type": "rest", "config": {"method": "POST", "url": url, **config}}
    assert (await api.post("/v1/tools", json=body)).status_code == 201


async def test_no_retry_by_default(api: httpx.AsyncClient, behaviors: Any) -> None:
    behaviors.reset(fail_first=1)
    await register(api, "flaky_default", f"{behaviors.url}/flaky", side_effects="write")
    await tool_agent(api, "no-retry", "flaky_default")
    run = await start_run(api, "no-retry", {}, wait=10)
    assert run["status"] == "failed" and run["error"]["code"] == "TOOL_ERROR" and "503" in run["error"]["message"]
    assert len(behaviors.named("flaky")) == 1


async def test_a_tool_that_fails_twice_with_503_is_called_three_times_with_one_key(api: httpx.AsyncClient, behaviors: Any) -> None:
    behaviors.reset(fail_first=2)
    await register(api, "flaky_retry", f"{behaviors.url}/flaky", side_effects="write", idempotent=True, retry=RETRY)
    await tool_agent(api, "retrying", "flaky_retry")
    run = await start_run(api, "retrying", {}, wait=10)
    assert run["status"] == "succeeded", run
    calls = behaviors.named("flaky")
    assert len(calls) == 3
    key = derive_idempotency_key(run["id"], "call", "step:call")
    assert [c["headers"]["idempotency-key"] for c in calls] == [key, key, key]
    assert [c["headers"]["x-atliq-attempt"] for c in calls] == ["1", "2", "3"]
    steps = (await api.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
    (call,) = steps[0]["tool_calls"]
    assert call["attempts"] == 3 and call["idempotency_key"] == key and call["result"] == {"ok": True, "call": 3}


async def test_a_400_is_never_retried(api: httpx.AsyncClient, behaviors: Any) -> None:
    await register(api, "always_bad", f"{behaviors.url}/bad", retry=RETRY)
    await tool_agent(api, "bad-agent", "always_bad")
    run = await start_run(api, "bad-agent", {}, wait=10)
    assert run["status"] == "failed" and len(behaviors.named("bad")) == 1


async def test_a_step_can_continue_after_a_tool_error(api: httpx.AsyncClient, behaviors: Any) -> None:
    await register(api, "always_bad2", f"{behaviors.url}/bad")
    await tool_agent(api, "soft-fail", "always_bad2", on_error="continue")
    run = await start_run(api, "soft-fail", {}, wait=10)
    assert run["status"] == "succeeded" and "400" in run["output"]["error"]


async def test_calls_carry_run_trace_and_key_headers(api: httpx.AsyncClient, tools_server: Any) -> None:
    await register_example_tools(api, tools_server.url)
    doc = sample_agent(
        "headers",
        [
            {"id": "read", "type": "tool", "tool": "lookup_order", "args": {"order_id": "O-1001"}, "next": "write"},
            {"id": "write", "type": "tool", "tool": "issue_refund", "args": {"order_id": "O-1001", "amount": 10}, "next": "done"},
            {"id": "done", "type": "end", "output": "{{ steps.write.output }}"},
        ],
        tools=["lookup_order", "issue_refund"],
    )
    await create_agent(api, doc)
    run = await start_run(api, "headers", {}, wait=10)
    assert run["status"] == "succeeded"
    read, write = [c for c in tools_server.calls if c["tool"] in ("lookup_order", "issue_refund")][-2:]
    for call, step in ((read, "read"), (write, "write")):
        h = call["headers"]
        assert h["x-atliq-run-id"] == run["id"] and h["x-atliq-step-id"] == step and h["x-atliq-attempt"] == "1"
        assert h["traceparent"].split("-")[1] == run["trace_id"]
    assert "idempotency-key" not in read["headers"]  # a read tool gets none
    assert write["headers"]["idempotency-key"] == derive_idempotency_key(run["id"], "write", "step:write")
    assert not any("x-atliq-principal" in c["headers"] for c in tools_server.calls)  # not forwarded unless configured


async def test_an_mcp_tool_is_discovered_called_with_validated_arguments_and_gets_traceparent(api: httpx.AsyncClient, tools_server: Any) -> None:
    created = await api.post("/v1/tools", json={"name": "ext", "type": "mcp", "config": {"url": f"{tools_server.url}/mcp"}})
    assert created.status_code == 201
    doc = sample_agent(
        "mcp-agent",
        [
            {"id": "sum", "type": "tool", "tool": "ext.add", "args": {"a": "{{ input.a }}", "b": 4}, "next": "refund"},
            {"id": "refund", "type": "tool", "tool": "ext.issue_refund", "args": {"order_id": "O-1001", "amount": 25}, "next": "done"},
            {"id": "done", "type": "end", "output": {"sum": "{{ steps.sum.output }}", "refund": "{{ steps.refund.output }}"}},
        ],
        tools=["ext.add", "ext.issue_refund"],
    )
    await create_agent(api, doc)
    run = await start_run(api, "mcp-agent", {"a": 3}, wait=10)
    assert run["status"] == "succeeded", run
    assert run["output"]["sum"] == {"sum": 7.0} and run["output"]["refund"]["order_id"] == "O-1001"
    sum_call, refund_call = [c for c in tools_server.calls if c["protocol"] == "mcp"][-2:]
    assert sum_call["meta"]["traceparent"].split("-")[1] == run["trace_id"]
    assert sum_call["meta"]["atliq/run-id"] == run["id"] and "atliq/idempotency-key" not in sum_call["meta"]
    key = derive_idempotency_key(run["id"], "refund", "step:refund")
    assert refund_call["meta"]["atliq/idempotency-key"] == key and refund_call["headers"]["idempotency-key"] == key
    steps = (await api.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
    assert steps[0]["tool_calls"][0]["tool_name"] == "ext.add" and steps[0]["tool_calls"][0]["tool_type"] == "mcp"
    before = len(tools_server.calls)
    bad = await start_run(api, "mcp-agent", {"a": "not a number"}, wait=10)
    assert bad["status"] == "failed" and "invalid arguments" in bad["error"]["message"]
    assert len(tools_server.calls) == before  # invalid arguments never reach the server


async def test_mcp_falls_back_to_the_earlier_protocol_revision(api: httpx.AsyncClient, tools_server: Any) -> None:
    module = tools_server.module
    old = list(module.SUPPORTED_REVISIONS)
    module.SUPPORTED_REVISIONS[:] = ["2025-11-25"]
    try:
        created = await api.post("/v1/tools", json={"name": "ext_old", "type": "mcp", "config": {"url": f"{tools_server.url}/mcp"}})
        assert created.status_code == 201 and len(created.json()["discovered"]) == 4
    finally:
        module.SUPPORTED_REVISIONS[:] = old


async def test_the_principal_is_forwarded_only_to_tools_that_ask_for_it(api: httpx.AsyncClient, tools_server: Any) -> None:
    import base64

    from atliq.agents.principal import verify_principal

    from conftest import SIGNING_KEY

    os.environ["REQUIRE_PRINCIPAL_TOOLS"] = "lookup_order"
    await register(api, "lookup_signed", f"{tools_server.url}/tools/lookup_order", method="GET", forward_principal=True)
    await register(api, "lookup_plain", f"{tools_server.url}/tools/lookup_order", method="GET")
    await api.post("/v1/tools", json={"name": "ext", "type": "mcp", "config": {"url": f"{tools_server.url}/mcp", "forward_principal": True}})
    await tool_agent(api, "signed", "lookup_signed", {"order_id": "O-1001"})
    await tool_agent(api, "plain", "lookup_plain", {"order_id": "O-1001"})
    principal = {"id": "u7", "roles": ["care", "ops"], "claims": {"tenant": "acme"}}
    ok = await start_run(api, "signed", {}, principal=principal, wait=10)
    assert ok["status"] == "succeeded", ok
    call = tools_server.calls[-1]
    assert call["principal"]["sub"] == "u7" and call["principal"]["roles"] == ["care", "ops"] and call["principal"]["claims"] == {"tenant": "acme"}
    token = call["headers"]["x-atliq-principal"]
    verified = verify_principal(token, base64.b64decode(SIGNING_KEY))
    assert verified.id == "u7" and list(verified.roles) == ["care", "ops"]
    recorded = len(tools_server.calls)
    refused = await start_run(api, "plain", {}, principal=principal, wait=10)  # the tool server demands a principal
    assert refused["status"] == "failed" and "401" in refused["error"]["message"]
    assert len(tools_server.calls) == recorded  # refused before it was recorded: no token had been sent
    # MCP: the token travels in _meta
    doc = sample_agent("mcp-signed", [{"id": "call", "type": "tool", "tool": "ext.lookup_order", "args": {"order_id": "O-1001"}, "next": "done"}, {"id": "done", "type": "end", "output": "{{ steps.call.output }}"}], tools=["ext.lookup_order"])
    await create_agent(api, doc)
    mcp = await start_run(api, "mcp-signed", {}, principal=principal, wait=10)
    assert mcp["status"] == "succeeded", mcp
    meta_call = [c for c in tools_server.calls if c["protocol"] == "mcp"][-1]
    assert meta_call["principal"]["sub"] == "u7" and "atliq/principal" in meta_call["meta"]


async def test_a_tool_server_rejects_a_token_signed_with_another_key(tools_server: Any, api: httpx.AsyncClient) -> None:
    from atliq.agents.context import Principal
    from atliq.agents.principal import PrincipalSigner

    os.environ["REQUIRE_PRINCIPAL_TOOLS"] = "lookup_order"
    forged = PrincipalSigner(b"another-key-another-key-another-key").sign(Principal("u7"), run_id="run_x", agent="a")
    async with httpx.AsyncClient() as c:
        r = await c.get(f"{tools_server.url}/tools/lookup_order", params={"order_id": "O-1001"}, headers={"X-Atliq-Principal": forged})
        assert r.status_code == 401
        none = await c.get(f"{tools_server.url}/tools/lookup_order", params={"order_id": "O-1001"})
        assert none.status_code == 401
    _ = api


async def test_an_expired_token_is_rejected_by_verify_principal() -> None:
    import pytest
    from atliq.agents.context import Principal
    from atliq.agents.principal import PrincipalSigner, verify_principal
    from atliq.errors import InvalidPrincipal

    key = b"k" * 32
    token = PrincipalSigner(key, ttl_s=300, now=lambda: 1000.0).sign(Principal("u1", ["care"]), run_id="r", agent="a")
    assert verify_principal(token, key, now=lambda: 1100.0).id == "u1"
    with pytest.raises(InvalidPrincipal):
        verify_principal(token, key, now=lambda: 1400.0)


async def test_a_secret_never_appears_in_responses_logs_events_or_exports(platform: Any, api: httpx.AsyncClient, tools_server: Any, capsys: Any) -> None:
    value = "sk-live-9f8e7d6c5b4a39281706"
    assert (await api.put("/v1/secrets/crm_token", json={"value": value})).status_code == 200
    body = {
        "name": "lookup_secret",
        "type": "rest",
        "config": {"method": "GET", "url": f"{tools_server.url}/tools/lookup_order", "headers": {"Authorization": "Bearer {{ secrets.crm_token }}"}},
        "input_schema": {"type": "object", "properties": {"order_id": {"type": "string"}}, "required": ["order_id"]},
    }
    assert (await api.post("/v1/tools", json=body)).status_code == 201
    await tool_agent(api, "secretive", "lookup_secret", {"order_id": "{{ input.order_id }}"})
    run = await start_run(api, "secretive", {"order_id": "O-1001"}, wait=10)
    assert run["status"] == "succeeded"
    assert tools_server.calls[-1]["headers"]["authorization"] == f"Bearer {value}"  # the tool got it
    seen = [json.dumps(run), (await api.get(f"/v1/runs/{run['id']}/steps")).text, (await api.get(f"/v1/runs/{run['id']}/events")).text,
            (await api.get("/v1/tools")).text, (await api.get("/v1/secrets")).text, (await api.get("/v1/agents/secretive")).text]
    export = await api.post("/v1/agents/secretive/export")
    assert export.status_code == 200
    import io
    import zipfile

    with zipfile.ZipFile(io.BytesIO(export.content)) as zf:
        for name in zf.namelist():
            if name.endswith((".whl", "uv.lock")):
                continue
            seen.append(zf.read(name).decode("utf-8", "replace"))
        env_example = zf.read(".env.example").decode()
        manifest = zf.read("atliq.toml").decode()
    assert "CRM_TOKEN" in env_example and "CRM_TOKEN" in manifest  # named, without a value
    assert all(value not in text for text in seen)
    out = capsys.readouterr()
    assert value not in out.out and value not in out.err
    async with platform.ctx.db.session() as s:
        from sqlalchemy import text as sql

        dump = (await s.execute(sql("SELECT row_to_json(t)::text FROM tool_calls t"))).scalars().all()
        stored = (await s.execute(sql("SELECT value_enc FROM secrets"))).scalars().all()
    assert all(value not in row for row in dump) and all(value.encode() not in bytes(b) for b in stored)
