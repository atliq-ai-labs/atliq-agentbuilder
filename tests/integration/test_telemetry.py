"""Telemetry: spans in one trace through the SDK tracer, OTLP export, metrics and JSON logs."""

from __future__ import annotations

import json
from typing import Any

from fastapi import FastAPI, Request
from opentelemetry.sdk.metrics.export import InMemoryMetricReader
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from atliq_agentbuilder.main import create_app
from conftest import (
    Platform,
    ServerThread,
    create_agent,
    register_example_tools,
    reset_database,
    start_run,
    wait_for,
)

CARE = {"id": "care-1", "roles": ["care"]}


async def test_a_run_produces_the_agent_conventions_in_one_trace(make_settings: Any, database_url: str, tools_server: Any, example_agent: Any) -> None:
    reset_database(database_url)
    exporter = InMemorySpanExporter()
    reader = InMemoryMetricReader()
    app = create_app(make_settings(), span_exporter=exporter, metric_reader=reader)
    async with app.router.lifespan_context(app):
        async with Platform(app, make_settings()).client() as api, Platform(app, make_settings()).client("ab-fin2-key") as fin:
            await register_example_tools(api, tools_server.url)
            await create_agent(api, example_agent("approval-demo"))
            run = await start_run(api, "approval-demo", {"order_id": "O-1042", "message": "refund"}, principal=CARE)
            await wait_for(api, run["id"], ("waiting_approval",))
            (approval,) = (await api.get("/v1/approvals", params={"status": "pending"})).json()["data"]
            await fin.post(f"/v1/approvals/{approval['id']}/decision", json={"decision": "approve"})
            done = await wait_for(api, run["id"])
    assert done["status"] == "succeeded"
    spans = [s for s in exporter.get_finished_spans() if format(s.context.trace_id, "032x") == done["trace_id"]]
    names = [s.name for s in spans]
    for expected in ("invoke_agent approval-demo", "chat mock", "execute_tool lookup_order", "execute_tool issue_refund"):
        assert expected in names, (expected, names)
    assert any(n.startswith("atliq.guardrail prompt_injection") for n in names) and any(n.startswith("atliq.approval") for n in names)
    invokes = [s for s in spans if s.name == "invoke_agent approval-demo"]
    assert len(invokes) == 2  # the run and its resume after the approval: two spans, one trace
    attrs = invokes[0].attributes
    assert attrs["gen_ai.agent.id"] == "approval-demo" and attrs["gen_ai.agent.name"] == "Refund with approval" and attrs["gen_ai.agent.version"] == "1"
    chat = next(s for s in spans if s.name == "chat mock")
    assert chat.attributes["gen_ai.usage.input_tokens"] > 0
    assert "gen_ai.input.messages" not in chat.attributes  # content is off by default
    tool = next(s for s in spans if s.name == "execute_tool lookup_order")
    assert "gen_ai.tool.call.arguments" not in tool.attributes
    metrics = reader.get_metrics_data()
    names = {m.name for rm in metrics.resource_metrics for sm in rm.scope_metrics for m in sm.metrics}
    assert {"atliq.runs", "atliq.run.duration", "atliq.tool.duration", "atliq.approvals", "atliq.guardrail.checks"} <= names


async def test_content_is_captured_only_when_asked(make_settings: Any, database_url: str, example_agent: Any) -> None:
    reset_database(database_url)
    exporter = InMemorySpanExporter()
    app = create_app(make_settings(otel_capture_content=True), span_exporter=exporter)
    async with app.router.lifespan_context(app):
        async with Platform(app, make_settings()).client() as api:
            await create_agent(api, example_agent("triage"))
            run = await start_run(api, "triage", {"message": "visible text"}, wait=10)
    chat = next(s for s in exporter.get_finished_spans() if s.name.startswith("chat") and format(s.context.trace_id, "032x") == run["trace_id"])
    assert "visible text" in str(chat.attributes["gen_ai.input.messages"])


async def test_spans_are_exported_over_otlp(make_settings: Any, database_url: str, example_agent: Any) -> None:
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

    received: list[bytes] = []
    collector = FastAPI()

    @collector.post("/v1/traces")
    async def traces(request: Request) -> dict[str, Any]:
        received.append(await request.body())
        return {}

    server = ServerThread(collector).start()
    try:
        reset_database(database_url)
        app = create_app(make_settings(otel_endpoint=server.url))
        async with app.router.lifespan_context(app):
            async with Platform(app, make_settings()).client() as api:
                await create_agent(api, example_agent("triage"))
                run = await start_run(api, "triage", {"message": "hello"}, wait=10)
        # leaving the app flushes the exporter
        seen: set[str] = set()
        for body in received:
            req = ExportTraceServiceRequest.FromString(body)
            for rs in req.resource_spans:
                for ss in rs.scope_spans:
                    for span in ss.spans:
                        if span.trace_id.hex() == run["trace_id"]:
                            seen.add(span.name)
        assert {"invoke_agent triage", "chat mock"} <= seen and any(n.startswith("atliq.guardrail") for n in seen), seen
    finally:
        server.stop()


async def test_logs_are_json_with_the_documented_fields(api: Any, capsys: Any, example_agent: Any) -> None:
    await create_agent(api, example_agent("triage"))
    run = await start_run(api, "triage", {"message": "hello"}, wait=10)
    await api.get(f"/v1/runs/{run['id']}")
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    access = [line for line in lines if line.get("path") == f"/v1/runs/{run['id']}"]
    assert access, lines[-5:]
    entry = access[-1]
    assert set(entry) == {"ts", "level", "request_id", "method", "path", "status", "duration_ms", "key_name", "run_id"}
    assert entry["method"] == "GET" and entry["status"] == 200 and entry["key_name"] == "dev" and entry["run_id"] == run["id"]
    assert entry["ts"].endswith("Z") and entry["request_id"].startswith("req_")
