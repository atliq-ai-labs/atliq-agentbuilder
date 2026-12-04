"""Runs: the example agents in mock mode, idempotent creation, waiting, listing, events, conversations, cancellation."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx

from conftest import create_agent, register_example_tools, sample_agent, start_run


async def register_knowledge(api: httpx.AsyncClient, behaviors: Any) -> None:
    secret = await api.put("/v1/secrets/rag_key", json={"value": "rag-key-value-1234"})
    assert secret.status_code == 200
    tool = {"name": "search_knowledge", "type": "knowledge", "config": {"base_url": behaviors.url, "api_key_secret": "rag_key", "collection": "handbook", "top_k": 3}}
    assert (await api.post("/v1/tools", json=tool)).status_code == 201


async def test_faq_bot_runs_a_knowledge_tool_then_the_model(api: httpx.AsyncClient, behaviors: Any, example_agent: Any) -> None:
    await register_knowledge(api, behaviors)
    await create_agent(api, example_agent("faq-bot"))
    run = await start_run(api, "faq-bot", {"question": "How long do I have to return an item?"}, wait=15)
    assert run["status"] == "succeeded", run
    assert run["output"]["text"].startswith("[mock] Question: How long do I have to return an item?")
    steps = (await api.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
    assert steps[0]["tool_calls"][0]["error"] is None, steps[0]["tool_calls"][0]
    assert behaviors.named("rag")[0]["headers"]["authorization"] == "Bearer rag-key-value-1234"
    assert behaviors.named("rag")[0]["headers"]["traceparent"].split("-")[1] == run["trace_id"]  # propagated to the RAG service
    assert [s["step_id"] for s in steps] == ["search", "answer", "done"]
    (call,) = steps[0]["tool_calls"]
    assert call["tool_type"] == "knowledge" and call["result"][0]["citation"] == "doc_1#2" and call["args"] == {"query": "How long do I have to return an item?"}
    assert "rag-key-value" not in json.dumps(steps)
    (model_call,) = steps[1]["model_calls"]
    assert model_call["model_alias"] == "default" and model_call["model"] == "mock" and model_call["prompt_tokens"] > 0
    assert "Refunds are accepted" in json.dumps(model_call["request"])
    assert run["usage"]["model_calls"] == 1 and run["usage"]["tool_calls"] == 1


async def test_faq_bot_answers_even_when_the_knowledge_base_is_down(api: httpx.AsyncClient, example_agent: Any) -> None:
    tool = {"name": "search_knowledge", "type": "knowledge", "config": {"base_url": "http://127.0.0.1:9", "api_key_secret": "rag_key", "collection": "handbook"}}
    await api.put("/v1/secrets/rag_key", json={"value": "x"})
    await api.post("/v1/tools", json=tool)
    await create_agent(api, example_agent("faq-bot"))
    run = await start_run(api, "faq-bot", {"question": "Anything?"}, wait=15)
    assert run["status"] == "succeeded"  # on_error: continue
    steps = (await api.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
    assert steps[0]["tool_calls"][0]["error"]["message"]


async def test_triage_routes_on_a_json_answer(api: httpx.AsyncClient, example_agent: Any) -> None:
    await create_agent(api, example_agent("triage"))
    urgent = await start_run(api, "triage", {"message": "My invoice is wrong"}, wait=10)
    assert urgent["output"] == {"queue": "urgent", "category": "billing"}  # the mock answers `true` and the first enum value
    other = await start_run(api, "triage", {"message": "hello"}, metadata={"mock_output": {"category": "technical", "urgent": False}}, wait=10)
    assert other["output"] == {"queue": "general", "category": "technical"}
    billing = await start_run(api, "triage", {"message": "hello"}, metadata={"mock_output": {"category": "billing", "urgent": False}}, wait=10)
    assert billing["output"]["queue"] == "billing"
    steps = (await api.get(f"/v1/runs/{other['id']}/steps")).json()["data"]
    assert [s["step_id"] for s in steps] == ["classify", "route", "general"]
    assert steps[1]["output"] == {"chosen": "general"} and steps[1]["rendered_input"]["default"] == "general"


async def test_an_invalid_model_answer_fails_with_its_code(api: httpx.AsyncClient, example_agent: Any) -> None:
    await create_agent(api, example_agent("triage"))
    run = await start_run(api, "triage", {"message": "x"}, metadata={"mock_output": {"category": "nonsense"}}, wait=10)
    assert run["status"] == "failed" and run["error"]["code"] == "INVALID_MODEL_OUTPUT"
    steps = (await api.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
    assert steps[0]["status"] == "failed" and steps[0]["error"]["code"] == "INVALID_MODEL_OUTPUT" and len(steps[0]["model_calls"]) == 2


async def test_idempotent_run_creation(api: httpx.AsyncClient, example_agent: Any) -> None:
    await create_agent(api, example_agent("triage"))
    await create_agent(api, sample_agent("other-agent", [{"id": "done", "type": "end", "output": "ok"}]))
    first = await api.post("/v1/agents/triage/runs", json={"input": {"message": "a"}}, headers={"Idempotency-Key": "k-1"})
    assert first.status_code == 202
    second = await api.post("/v1/agents/triage/runs", json={"input": {"message": "a"}}, headers={"Idempotency-Key": "k-1"})
    assert second.status_code == 200 and second.json()["id"] == first.json()["id"]
    other_agent = await api.post("/v1/agents/other-agent/runs", json={"input": {}}, headers={"Idempotency-Key": "k-1"})
    assert other_agent.status_code == 202 and other_agent.json()["id"] != first.json()["id"]
    fresh = await api.post("/v1/agents/triage/runs", json={"input": {"message": "a"}}, headers={"Idempotency-Key": "k-2"})
    assert fresh.json()["id"] != first.json()["id"]
    tasks = [api.post("/v1/agents/triage/runs", json={"input": {"message": "b"}}, headers={"Idempotency-Key": "race"}) for _ in range(6)]
    ids = {r.json()["id"] for r in await asyncio.gather(*tasks)}
    assert len(ids) == 1
    too_long = await api.post("/v1/agents/triage/runs", json={"input": {"message": "a"}}, headers={"Idempotency-Key": "x" * 129})
    assert too_long.status_code == 422
    runs = (await api.get("/v1/runs", params={"agent_id": "triage"})).json()["data"]
    assert len(runs) == 3


async def test_an_old_idempotency_key_can_be_used_again(platform: Any, api: httpx.AsyncClient, example_agent: Any) -> None:
    from sqlalchemy import text

    await create_agent(api, example_agent("triage"))
    first = (await api.post("/v1/agents/triage/runs", json={"input": {"message": "a"}}, headers={"Idempotency-Key": "old"})).json()
    async with platform.ctx.db.session() as s:
        await s.execute(text("UPDATE runs SET created_at = now() - interval '25 hours' WHERE id = :id"), {"id": first["id"]})
    again = await api.post("/v1/agents/triage/runs", json={"input": {"message": "a"}}, headers={"Idempotency-Key": "old"})
    assert again.status_code == 202 and again.json()["id"] != first["id"]


async def test_wait_returns_the_finished_run_or_a_queued_one(api: httpx.AsyncClient, example_agent: Any) -> None:
    await create_agent(api, example_agent("triage"))
    done = await api.post("/v1/agents/triage/runs", json={"input": {"message": "a"}, "wait": 10})
    assert done.status_code == 200 and done.json()["status"] == "succeeded" and done.json()["finished_at"]
    queued = await api.post("/v1/agents/triage/runs", json={"input": {"message": "a"}})
    assert queued.status_code == 202 and queued.json()["status"] in ("queued", "running", "succeeded")
    assert (await api.post("/v1/agents/triage/runs", json={"input": {}, "wait": 31})).status_code == 422
    assert (await api.post("/v1/agents/ghost/runs", json={"input": {}})).json()["error"]["code"] == "AGENT_NOT_FOUND"


async def test_listing_filters_and_search(api: httpx.AsyncClient, example_agent: Any) -> None:
    await create_agent(api, example_agent("triage"))
    await create_agent(api, sample_agent("other-agent", [{"id": "done", "type": "end", "output": "ok"}]))
    runs = [await start_run(api, "triage", {"message": str(i)}, wait=10) for i in range(3)]
    other = await start_run(api, "other-agent", {}, wait=10)
    failing = await start_run(api, "triage", {"message": "x"}, metadata={"mock_output": {"category": "nonsense"}}, wait=10)
    everything = (await api.get("/v1/runs")).json()["data"]
    assert len(everything) == 5 and everything[0]["id"] == failing["id"]  # newest first
    assert {r["id"] for r in (await api.get("/v1/runs", params={"agent_id": "other-agent"})).json()["data"]} == {other["id"]}
    assert [r["id"] for r in (await api.get("/v1/runs", params={"status": "failed"})).json()["data"]] == [failing["id"]]
    assert len((await api.get("/v1/runs", params={"status": "failed,succeeded"})).json()["data"]) == 5
    after = (await api.get("/v1/runs", params={"created_after": runs[1]["created_at"]})).json()["data"]
    assert {r["id"] for r in after} == {runs[2]["id"], other["id"], failing["id"]}
    prefix = runs[0]["id"][:14]
    assert [r["id"] for r in (await api.get("/v1/runs", params={"q": prefix})).json()["data"]] == [runs[0]["id"]]
    assert (await api.get("/v1/runs", params={"q": "run_ZZZ"})).json()["data"] == []
    page = (await api.get("/v1/runs", params={"limit": 2})).json()
    assert len(page["data"]) == 2 and page["next_cursor"]
    seen = {r["id"] for r in page["data"]}
    cursor = page["next_cursor"]
    while cursor:
        nxt = (await api.get("/v1/runs", params={"limit": 2, "cursor": cursor})).json()
        seen |= {r["id"] for r in nxt["data"]}
        cursor = nxt["next_cursor"]
    assert len(seen) == 5


def parse_sse(text: str) -> list[dict[str, Any]]:
    events = []
    for block in text.split("\n\n"):
        data = [line[5:].strip() for line in block.splitlines() if line.startswith("data:")]
        if data:
            events.append(json.loads("".join(data)))
    return events


async def test_the_event_stream(api: httpx.AsyncClient, example_agent: Any) -> None:
    await create_agent(api, example_agent("triage"))
    run = await start_run(api, "triage", {"message": "a"}, wait=10)
    r = await api.get(f"/v1/runs/{run['id']}/events")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    events = parse_sse(r.text)
    types = [e["type"] for e in events]
    assert types[0] == "run.status" and events[0]["status"] == "queued"
    assert types[1] == "run.status" and events[1]["status"] == "running" and types.index("step.started") > types.index("guardrail.checked")
    assert "step.finished" in types and "guardrail.checked" in types
    assert types[-1] == "run.status" and events[-1]["status"] == "succeeded" and events[-1]["output"] == run["output"]
    seqs = [e["seq"] for e in events]
    assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
    assert all(e["run_id"] == run["id"] and e["time"].endswith("Z") for e in events)
    started = next(e for e in events if e["type"] == "step.started")
    assert started["step_id"] == "classify" and started["step_type"] == "llm"
    assert "id: 1\nevent: run.status" in r.text
    replay = await api.get(f"/v1/runs/{run['id']}/events", headers={"Last-Event-ID": str(seqs[3])})
    assert [e["seq"] for e in parse_sse(replay.text)] == seqs[4:]
    assert (await api.get("/v1/runs/run_nope/events")).status_code == 404


async def test_the_sdk_client_reads_the_event_stream(platform: Any, example_agent: Any) -> None:
    from atliq.agents import Client
    from atliq.agents.events import StepFinished, StepStarted

    async with platform.client() as api:
        await create_agent(api, example_agent("triage"))
        run = await start_run(api, "triage", {"message": "a"}, wait=10)
    client = Client("http://test", "ab-dev-key-0001", client=platform.client())
    seen = [e async for e in client.runs.events(run["id"])]
    assert any(isinstance(e, StepStarted) for e in seen) and any(isinstance(e, StepFinished) for e in seen)
    assert seen[-1].type == "run.status" and seen[-1].data["status"] == "succeeded"  # type: ignore[union-attr]
    await client.aclose()


async def test_conversations_carry_history(api: httpx.AsyncClient) -> None:
    doc = sample_agent(
        "chatty",
        [
            {"id": "reply", "type": "llm", "prompt": "Reply to: {{ input.message }}", "history": True, "next": "done"},
            {"id": "done", "type": "end", "output": {"text": "{{ steps.reply.output.text }}"}},
        ],
    )
    await create_agent(api, doc)
    conv = (await api.post("/v1/conversations", json={"agent_id": "chatty"})).json()
    assert conv["id"].startswith("cnv_")
    first = await start_run(api, "chatty", {"message": "My name is Asha"}, conversation_id=conv["id"], wait=10)
    second = await start_run(api, "chatty", {"message": "What is my name?"}, conversation_id=conv["id"], wait=10)
    steps = (await api.get(f"/v1/runs/{second['id']}/steps")).json()["data"]
    history = steps[0]["model_calls"][0]["request"]["messages"]
    assert [m["role"] for m in history] == ["user", "assistant", "user"]
    assert history[0]["content"] == "My name is Asha" and history[1]["content"].startswith("[mock] Reply to: My name is Asha")
    got = (await api.get(f"/v1/conversations/{conv['id']}")).json()
    assert [m["role"] for m in got["messages"]] == ["user", "assistant", "user", "assistant"]
    assert got["messages"][0]["run_id"] == first["id"]
    other = (await api.post("/v1/conversations", json={"agent_id": "chatty"})).json()
    await create_agent(api, sample_agent("else", [{"id": "done", "type": "end", "output": "x"}]))
    mismatch = await api.post("/v1/agents/else/runs", json={"input": {}, "conversation_id": other["id"]})
    assert mismatch.status_code == 409
    assert (await api.post("/v1/agents/chatty/runs", json={"input": {}, "conversation_id": "cnv_nope"})).status_code == 404
    assert (await api.post("/v1/conversations", json={"agent_id": "ghost"})).status_code == 404
    assert (await api.get("/v1/conversations/cnv_nope")).status_code == 404


async def test_cancel_a_queued_and_a_running_run(make_platform: Any, tools_server: Any, example_agent: Any) -> None:
    import os

    p = await make_platform(workers=1)
    async with p.client() as api:
        await register_example_tools(api, tools_server.url)
        await create_agent(api, example_agent("approval-demo"))
        os.environ["ISSUE_REFUND_DELAY_S"] = "3"
        # a run that reaches the slow refund call, then a second run that waits in the queue behind it
        slow = await start_run(api, "approval-demo", {"order_id": "O-1001", "message": "refund"}, principal={"id": "care-1", "roles": ["care"]})
        for _ in range(100):
            if tools_server.calls and tools_server.calls[-1]["tool"] == "issue_refund":
                break
            await asyncio.sleep(0.05)
        queued = await start_run(api, "approval-demo", {"order_id": "O-1001", "message": "refund"})
        assert (await api.get(f"/v1/runs/{queued['id']}")).json()["status"] == "queued"
        gone = await api.post(f"/v1/runs/{queued['id']}/cancel")
        assert gone.json()["status"] == "cancelled" and gone.json()["error"]["code"] == "CANCELLED"
        stopped = await api.post(f"/v1/runs/{slow['id']}/cancel")
        assert stopped.status_code == 200 and stopped.json()["status"] == "cancelled"
        assert (await api.get(f"/v1/runs/{slow['id']}")).json()["finished_at"]
        events = parse_sse((await api.get(f"/v1/runs/{slow['id']}/events")).text)
        assert events[-1]["type"] == "run.status" and events[-1]["status"] == "cancelled"
        assert (await api.post("/v1/runs/run_nope/cancel")).status_code == 404
        # the refund the tools server was already making finishes on its side: let it land before the next test
        for _ in range(100):
            if tools_server.refunds:
                break
            await asyncio.sleep(0.1)
        # the worker is free again
        os.environ.pop("ISSUE_REFUND_DELAY_S", None)
        again = await start_run(api, "approval-demo", {"order_id": "O-3003", "message": "refund"}, wait=15)
        assert again["status"] == "succeeded"
