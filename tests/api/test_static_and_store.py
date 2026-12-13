"""The console is served at ``/`` with a single-page fallback; content storage; agent steps."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx

from atliq_agentbuilder import main as main_module
from conftest import create_agent, register_example_tools, sample_agent, start_run


async def test_the_console_is_served_with_a_single_page_fallback(platform: Any, monkeypatch: Any, tmp_path: Path) -> None:
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_text("<!doctype html><title>console</title><div id=root></div>", encoding="utf-8")
    (static / "assets" / "app.js").write_text("console.log('app')", encoding="utf-8")
    monkeypatch.setattr(main_module, "STATIC_DIR", static)
    async with platform.client(None) as c:
        root = await c.get("/")
        assert root.status_code == 200 and "console" in root.text and root.headers["content-type"].startswith("text/html")
        deep = await c.get("/agents/refund-helper/edit")
        assert deep.status_code == 200 and "console" in deep.text  # a client-side route
        assert (await c.get("/assets/app.js")).text == "console.log('app')"
        missing_api = await c.get("/v1/nothing/here")
        assert missing_api.status_code == 404 and missing_api.json()["error"]["code"] == "NOT_FOUND"
        assert (await c.get("/auth/unknown")).json()["error"]["code"] == "NOT_FOUND"
        assert (await c.get("/health")).json()["status"] == "ok"
        docs = await c.get("/docs")
        assert docs.status_code == 200 and "API reference" in docs.text and "jsdelivr" not in docs.text
        spec = await c.get("/openapi.json")
        assert spec.status_code == 200 and spec.json()["info"]["title"] == "Atliq AgentBuilder API"
        escaped = await c.get("/%2e%2e/%2e%2e/pyproject.toml")
        assert "atliq-agentbuilder" not in escaped.text  # nothing outside the static directory is served
    (static / "index.html").unlink()
    async with platform.client(None) as c:
        assert "not built" in (await c.get("/anything")).text


async def test_without_a_console_build_the_placeholder_links_to_the_api_reference(platform: Any, monkeypatch: Any, tmp_path: Path) -> None:
    monkeypatch.setattr(main_module, "STATIC_DIR", tmp_path / "no-build")
    async with platform.client(None) as c:
        text = (await c.get("/")).text
    assert "/docs" in text and "console is not built" in text.lower()


async def test_content_is_not_stored_when_store_content_is_off(make_platform: Any, example_agent: Any) -> None:
    p = await make_platform(store_content=False)
    async with p.client() as api:
        await create_agent(api, example_agent("triage"))
        run = await start_run(api, "triage", {"message": "private words"}, wait=10)
        assert run["status"] == "succeeded"
        steps = (await api.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
        call = steps[0]["model_calls"][0]
        assert call["request"] is None and call["response"] is None and call["prompt_tokens"] > 0 and call["model_alias"] == "default"
        assert steps[0]["rendered_input"] is None


async def test_an_agent_step_records_its_model_calls_and_events(api: httpx.AsyncClient, tools_server: Any) -> None:
    await register_example_tools(api, tools_server.url)
    doc = sample_agent(
        "tool-user",
        [
            {"id": "think", "type": "agent", "prompt": "Add numbers for {{ input.who }}", "tools": ["add"], "next": "done"},
            {"id": "done", "type": "end", "output": {"text": "{{ steps.think.output.text }}", "calls": "{{ steps.think.output.tool_calls }}"}},
        ],
        tools=["add"],
    )
    await create_agent(api, doc)
    run = await start_run(api, "tool-user", {"who": "Asha"}, wait=10)
    assert run["status"] == "succeeded", run
    assert run["output"]["text"].startswith("[mock] Add numbers for Asha") and run["output"]["calls"] == []
    steps = (await api.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
    assert steps[0]["type"] == "agent" and steps[0]["rendered_input"]["prompt"] == "Add numbers for Asha"
    (model_call,) = steps[0]["model_calls"]
    assert model_call["response"]["text"].startswith("[mock]") and model_call["request"]["tools"] == ["add"]
    events = (await api.get(f"/v1/runs/{run['id']}/events")).text
    assert "event: model.requested" in events and "text_delta" not in events and "event: text.delta" not in events


async def test_the_models_and_version_endpoints_need_no_model(api: httpx.AsyncClient) -> None:
    models = (await api.get("/v1/models")).json()
    assert models["next_cursor"] is None and models["data"][0]["alias"] == "default"
    assert models["data"][0]["price"] == {"input_per_million": 0.0, "output_per_million": 0.0, "currency": "USD"}
    assert (await api.get("/v1/budgets")).json() == {"data": [], "next_cursor": None}
    assert (await api.get("/v1/secrets")).json() == {"data": [], "next_cursor": None}
