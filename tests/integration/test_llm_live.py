"""The ``openai_compatible`` provider, against a mocked HTTP endpoint."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import respx

from conftest import create_agent, start_run


def completion(content: str, prompt: int = 11, out: int = 4) -> httpx.Response:
    return httpx.Response(200, json={"model": "big", "choices": [{"message": {"content": content}, "finish_reason": "stop"}], "usage": {"prompt_tokens": prompt, "completion_tokens": out}})


async def test_a_live_model_answers_and_is_billed_from_its_usage(make_platform: Any, example_agent: Any) -> None:
    p = await make_platform(llm_mode="live", llm_base_url="http://llm.test/v1", llm_api_key="k-123", llm_model="big")
    async with p.client() as api, respx.mock(assert_all_called=False) as router:
        route = router.post("http://llm.test/v1/chat/completions").mock(return_value=completion('{"category": "billing", "urgent": false}'))
        await create_agent(api, example_agent("triage"))
        run = await start_run(api, "triage", {"message": "my invoice is wrong"}, wait=10)
        assert run["status"] == "succeeded" and run["output"] == {"queue": "billing", "category": "billing"}
        request = route.calls[0].request
        body = json.loads(request.content)
        assert request.headers["authorization"] == "Bearer k-123" and body["model"] == "big"
        assert body["response_format"]["type"] == "json_schema" and body["temperature"] == 0.2 and body["max_tokens"] == 1024
        assert run["usage"] == {"input_tokens": 11, "output_tokens": 4, "model_calls": 1, "tool_calls": 0}
        steps = (await api.get(f"/v1/runs/{run['id']}/steps")).json()["data"]
        call = steps[0]["model_calls"][0]
        assert call["model"] == "big" and call["prompt_tokens"] == 11 and call["completion_tokens"] == 4 and call["latency_ms"] >= 0
        models = (await api.get("/v1/models")).json()["data"]
        assert models[0]["provider"] == "openai_compatible" and models[0]["base_url"] == "http://llm.test/v1" and models[0]["model"] == "big"
        assert "k-123" not in json.dumps(models)


async def test_model_failures_have_their_own_codes(make_platform: Any, example_agent: Any) -> None:
    p = await make_platform(llm_mode="live", llm_base_url="http://llm.test/v1", llm_api_key="k", llm_model="big")
    async with p.client() as api, respx.mock(assert_all_called=False) as router:
        route = router.post("http://llm.test/v1/chat/completions")
        await create_agent(api, example_agent("triage"))
        route.mock(return_value=httpx.Response(429, json={"error": {"message": "slow down"}}, headers={"Retry-After": "2"}))
        limited = await start_run(api, "triage", {"message": "x"}, wait=10)
        assert limited["status"] == "failed" and limited["error"]["code"] == "LLM_RATE_LIMITED" and limited["error"]["details"]["status"] == 429
        route.mock(return_value=httpx.Response(503, json={"error": "down"}))
        down = await start_run(api, "triage", {"message": "x"}, wait=10)
        assert down["error"]["code"] == "LLM_UNAVAILABLE" and down["error"]["details"]["retryable"] is True
        route.mock(side_effect=httpx.ReadTimeout("took too long"))
        slow = await start_run(api, "triage", {"message": "x"}, wait=10)
        assert slow["error"]["code"] == "LLM_TIMEOUT"
        route.mock(side_effect=httpx.ConnectError("refused"))
        gone = await start_run(api, "triage", {"message": "x"}, wait=10)
        assert gone["error"]["code"] == "LLM_UNAVAILABLE"
        calls = (await api.get(f"/v1/runs/{slow['id']}/steps")).json()["data"][0]["model_calls"]
        assert calls[0]["response"]["error"]  # the failed attempt is recorded


async def test_a_fallback_alias_tries_the_next_model(make_platform: Any, example_agent: Any, tmp_path: Path) -> None:
    models = tmp_path / "models.yaml"
    models.write_text(
        "default:\n  provider: openai_compatible\n  base_url: http://primary.test/v1\n  model: first\n  fallback: [backup]\n"
        "backup:\n  provider: openai_compatible\n  base_url: http://backup.test/v1\n  model: second\n",
        encoding="utf-8",
    )
    p = await make_platform(llm_mode="live", models_file=str(models))
    async with p.client() as api, respx.mock(assert_all_called=False) as router:
        primary = router.post("http://primary.test/v1/chat/completions").mock(return_value=httpx.Response(503, json={"error": "down"}))
        backup = router.post("http://backup.test/v1/chat/completions").mock(return_value=completion('{"category": "other", "urgent": false}'))
        await create_agent(api, example_agent("triage"))
        run = await start_run(api, "triage", {"message": "x"}, wait=10)
        assert run["status"] == "succeeded" and run["output"]["queue"] == "general"
        assert primary.call_count == 1 and backup.call_count == 1
        listed = {m["alias"]: m for m in (await api.get("/v1/models")).json()["data"]}
        assert listed["default"]["fallback"] == ["backup"]
