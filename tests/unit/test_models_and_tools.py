"""Model aliases and prices, the tool registry, archives, the runner client and events."""

from __future__ import annotations

import asyncio
import json
import sys
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from atliq.agents.events import StepStarted, TextDelta, ToolCalled
from atliq.agents.models import FallbackModel
from atliq.agents.models.base import Message, ModelSettings, ToolSpec
from atliq.agents.models.mock import MockModel

from atliq_agentbuilder.config import Settings
from atliq_agentbuilder.core.errors import ApiError
from atliq_agentbuilder.platform.events import SDK_TO_PLATFORM, event_dict, sse_frame, to_platform_event
from atliq_agentbuilder.platform.modelcfg import ModelsConfig, PlatformPriceTable, load_prices
from atliq_agentbuilder.platform.tool_registry import (
    exposed_names,
    secret_refs,
    substitute_secrets,
    validate_config,
)
from atliq_agentbuilder.projects import egress
from atliq_agentbuilder.projects.runner_client import run_command, system_env
from atliq_agentbuilder.projects.storage import inspect_archive

MANIFEST = '[project]\nkind = "agent"\nname = "demo-agent"\nentrypoint = "demo.agent:agent"\n'


def settings_with(tmp_path: Path, models: str, **kw: Any) -> Settings:
    f = tmp_path / "models.yaml"
    f.write_text(models, encoding="utf-8")
    return Settings(models_file=str(f), prices_file=str(tmp_path / "none.yaml"), **kw)


def test_the_price_table_accepts_patterns(tmp_path: Path) -> None:
    f = tmp_path / "prices.yaml"
    f.write_text("prices:\n  - {model: 'gpt-x', input_per_million: 2.0, output_per_million: 8.0, currency: USD}\n  - {model: '*', input_per_million: 0.0, output_per_million: 0.0, currency: EUR}\n", encoding="utf-8")
    table = load_prices(str(f))
    assert table.cost("gpt-x", 1_000_000, 500_000) == 6.0 and table.currency("gpt-x") == "USD"
    assert table.cost("anything", 10, 10) == 0.0 and table.known("anything") and table.currency("anything") == "EUR"
    assert PlatformPriceTable().cost("x", 1, 1) is None and not PlatformPriceTable().known("x")


def test_aliases_expand_the_environment_and_build_mock_or_live_models(tmp_path: Path) -> None:
    yaml_text = (
        "default:\n  provider: openai_compatible\n  base_url: ${LLM_BASE_URL}\n  api_key_env: LLM_API_KEY\n  model: ${LLM_MODEL}\n  temperature: 0.1\n"
        "fast:\n  provider: openai_compatible\n  base_url: http://fast.test/v1\n  model: small\n  fallback: [default]\n"
        "offline:\n  provider: mock\n"
    )
    live = ModelsConfig.load(settings_with(tmp_path, yaml_text, llm_mode="live", llm_base_url="http://llm.test/v1", llm_api_key="k1", llm_model="big"))
    registry = live.registry()
    default = registry.resolve("default")
    assert default.name == "big" and default.base_url == "http://llm.test/v1"  # type: ignore[attr-defined]
    assert isinstance(registry.resolve("fast"), FallbackModel) and isinstance(registry.resolve("offline"), MockModel)
    assert live.effective_provider(live.aliases["default"]) == "openai_compatible" and live.effective_provider(live.aliases["offline"]) == "mock"
    mock = ModelsConfig.load(settings_with(tmp_path, yaml_text, llm_mode="mock")).registry(mock_output={"a": 1})
    assert all(isinstance(mock.resolve(a), MockModel) for a in ("default", "fast", "offline"))
    assert mock.resolve("default").mock_output == {"a": 1}  # type: ignore[attr-defined]
    with pytest.raises(Exception, match="base_url is empty"):
        ModelsConfig.load(settings_with(tmp_path, yaml_text, llm_mode="live")).registry()
    with pytest.raises(Exception, match="unknown alias"):
        ModelsConfig.load(settings_with(tmp_path, "a:\n  provider: mock\n  fallback: [ghost]\n"))


async def test_the_openai_compatible_provider_over_http(tmp_path: Path) -> None:
    cfg = ModelsConfig.load(settings_with(tmp_path, "default:\n  provider: openai_compatible\n  base_url: ${LLM_BASE_URL}\n  api_key_env: LLM_API_KEY\n  model: ${LLM_MODEL}\n  temperature: 0.3\n  max_tokens: 77\n", llm_mode="live", llm_base_url="http://llm.test/v1", llm_api_key="secret-key", llm_model="m1"))
    model = cfg.registry().resolve("default")
    with respx.mock(assert_all_called=False) as router:
        route = router.post("http://llm.test/v1/chat/completions").mock(
            return_value=httpx.Response(200, json={"model": "m1", "choices": [{"message": {"content": "hi there"}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 7, "completion_tokens": 3}})
        )
        response = await model.request([Message.user("hello")], [ToolSpec(name="t", description="d")], ModelSettings())
        assert response.text == "hi there" and response.usage.input_tokens == 7 and response.usage.output_tokens == 3
        request = route.calls[0].request
        body = json.loads(request.content)
        assert request.headers["authorization"] == "Bearer secret-key" and body["model"] == "m1"
        assert body["temperature"] == 0.3 and body["max_tokens"] == 77 and body["tools"][0]["function"]["name"] == "t"
        route.mock(return_value=httpx.Response(200, json={"choices": [{"message": {"content": "{}"}}], "usage": {}}))
        await model.request([Message.user("x")], [], ModelSettings(output_schema={"type": "object"}))
        assert json.loads(route.calls[1].request.content)["response_format"]["type"] == "json_schema"
        route.mock(return_value=httpx.Response(429, json={"error": {"message": "slow down"}}))
        from atliq.errors import ModelError

        with pytest.raises(ModelError) as excinfo:
            await model.request([Message.user("x")], [], ModelSettings())
        assert excinfo.value.status == 429 and excinfo.value.retryable


def test_events_map_to_platform_names() -> None:
    now = datetime(2026, 1, 1, tzinfo=UTC)
    started = to_platform_event(StepStarted(run_id="r", seq=1, time=now, step_id="s", step_type="llm"))
    assert started == ("step.started", {"step_id": "s", "step_type": "llm", "time": "2026-01-01T00:00:00Z"})
    called = to_platform_event(ToolCalled(run_id="r", seq=2, time=now, call_id="c", tool="t", arguments={"a": 1}))
    assert called is not None and called[0] == "tool.called" and called[1]["arguments"] == {"a": 1}
    assert to_platform_event(TextDelta(run_id="r", seq=3, time=now, text="x")) is None
    assert set(SDK_TO_PLATFORM.values()) >= {"step.started", "step.finished", "tool.called", "guardrail.checked", "approval.requested", "budget.warning"}


def test_sse_frames() -> None:
    frame = sse_frame({"type": "run.status", "run_id": "r", "seq": 4, "time": "t", "status": "running"})
    assert frame.startswith(b"id: 4\nevent: run.status\ndata: {") and frame.endswith(b"\n\n")
    from atliq_agentbuilder.db import models as m

    row = m.RunEvent(run_id="r", seq=1, type="step.started", data={"step_id": "s", "time": "2026-01-01T00:00:00Z"})
    assert event_dict(row) == {"type": "step.started", "run_id": "r", "seq": 1, "time": "2026-01-01T00:00:00Z", "step_id": "s"}


def test_tool_configurations() -> None:
    cfg = validate_config("rest", {"method": "POST", "url": "http://x/{{ args.id }}", "headers": {"Authorization": "Bearer {{ secrets.tok }}"}, "retry": {"max_attempts": 2}}, {"type": "object"})
    assert cfg["retry"] == {"max_attempts": 2, "backoff_s": 0.5, "retry_on": ["Timeout", "ConnectionFailed", "Http5xx", "Http429"]}
    assert secret_refs(cfg) == {"tok"} and secret_refs({"api_key_secret": "rag_key", "x": "{{ secrets.a }}"}) == {"rag_key", "a"}
    with pytest.raises(ApiError) as bad:
        validate_config("rest", {"url": "http://x", "unknown": 1}, None)
    assert bad.value.status == 422 and bad.value.details[0]["path"] == "config.unknown"
    with pytest.raises(ApiError):
        validate_config("nope", {}, None)
    with pytest.raises(ApiError):
        validate_config("rest", {"url": "http://x"}, {"type": "not-a-type"})


def test_secret_substitution_names_the_missing_secret_only() -> None:
    from atliq.errors import ToolError

    assert substitute_secrets({"A": "Bearer {{ secrets.tok }}", "B": "plain"}, {"tok": "abc"}) == {"A": "Bearer abc", "B": "plain"}
    with pytest.raises(ToolError) as exc:
        substitute_secrets({"A": "{{ secrets.other }}"}, {"tok": "abc"})
    assert "other" in str(exc.value) and "abc" not in str(exc.value)


def test_exposed_tool_names() -> None:
    from atliq_agentbuilder.db import models as m

    group = m.Tool(name="ext", type="mcp", config={"url": "http://x"}, discovered=[{"name": "add"}, {"name": "sub"}])
    single = m.Tool(name="ext-add", type="mcp", config={"url": "http://x", "tool": "add"}, discovered=[{"name": "add"}])
    rest = m.Tool(name="r", type="rest", config={"url": "http://x"}, discovered=None)
    assert exposed_names(group) == ["ext.add", "ext.sub"] and exposed_names(single) == ["ext-add"] and exposed_names(rest) == ["r"]


def zipped(files: dict[str, str]) -> bytes:
    import io

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for k, v in files.items():
            zf.writestr(k, v)
    return buf.getvalue()


def test_a_project_in_one_directory_is_found() -> None:
    info = inspect_archive(zipped({"demo/atliq.toml": MANIFEST, "demo/requirements.lock": "x", "demo/src/demo/agent.py": ""}), 1_000_000)
    assert info.prefix == "demo/" and info.manifest.project.name == "demo-agent" and len(info.sha256) == 64
    flat = inspect_archive(zipped({"atliq.toml": MANIFEST, "requirements.lock": "x"}), 1_000_000)
    assert flat.prefix == ""
    with pytest.raises(ApiError) as pipeline:
        inspect_archive(zipped({"atliq.toml": MANIFEST.replace("agent", "pipeline", 1), "requirements.lock": "x"}), 1_000_000)
    assert pipeline.value.code == "UNSUPPORTED_PROJECT_KIND"


def test_the_runner_environment_holds_only_system_variables() -> None:
    env = system_env({"PATH": "/bin", "SYSTEMROOT": "C:\\Windows", "DATABASE_URL": "x", "API_KEYS": "y", "HOME": "/h"})
    assert set(env) == {"PATH", "SYSTEMROOT", "HOME"}
    assert egress.proxy_env("", ["a:1"]) == {}
    proxy = egress.proxy_env("http://proxy:3128", ["b:2", "a:1"])
    assert proxy["HTTPS_PROXY"] == "http://proxy:3128" and proxy["ATLIQ_EGRESS_ALLOW"] == "a:1,b:2"


async def test_commands_stream_their_output_and_stop_at_the_timeout(tmp_path: Path) -> None:
    lines: list[str] = []
    code = await run_command([sys.executable, "-c", "print('one'); print('two')"], cwd=tmp_path, env=system_env(), on_line=lines.append, timeout_s=30)
    assert code == 0 and lines == ["one", "two"]
    lines.clear()
    started = asyncio.get_running_loop().time()
    code = await run_command([sys.executable, "-c", "import time; print('x', flush=True); time.sleep(30)"], cwd=tmp_path, env=system_env(), on_line=lines.append, timeout_s=1)
    assert code != 0 and asyncio.get_running_loop().time() - started < 15
