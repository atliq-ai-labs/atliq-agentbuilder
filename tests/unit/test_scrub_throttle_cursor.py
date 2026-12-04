"""Secret scrubbing of tool results, the login throttle and the cursor checks."""

from __future__ import annotations

import base64
import json

import httpx
import pytest
from atliq.agents.context import Principal

from atliq_agentbuilder.core.auth import LoginThrottle
from atliq_agentbuilder.core.errors import ApiError
from atliq_agentbuilder.core.pagination import decode_cursor, encode_cursor
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.platform import tool_registry as reg

SECRET = "SUPERSECRETVALUE-9f8e7d6c"


def test_scrub_replaces_secret_values_at_any_depth() -> None:
    value = {"headers": {"x-api-key": SECRET, SECRET: "k"}, "list": [f"token={SECRET}", 3, None], "n": 1}
    out = reg.scrub(value, {"leak": SECRET})
    assert SECRET not in json.dumps(out) and out["headers"]["x-api-key"] == reg.REDACTED and out["n"] == 1
    assert reg.scrub("plain", {"leak": SECRET}) == "plain"
    assert reg.scrub("abc", {"short": "abc"}) == "abc"  # values too short to be told from other text are left alone
    assert reg.scrub({"a": 1}, {}) == {"a": 1}


async def test_a_tool_that_echoes_a_credential_does_not_return_it() -> None:
    def echo(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"seen": dict(request.headers), "text": f"key is {request.headers['x-api-key']}"})

    def refuse(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": f"bad key {request.headers['x-api-key']}"})

    for handler in (echo, refuse):
        row = m.Tool(
            name="leaky",
            type="rest",
            description="",
            config={"method": "GET", "url": "http://tool.test/x", "headers": {"X-Api-Key": "{{ secrets.leak }}"}},
            input_schema={"type": "object", "properties": {}},
        )
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            builder = reg.ToolBuilder({"leak": SECRET}, http_client=client)
            (tool,) = builder.build(row)
            result = await reg.call_once(tool, {}, principal=Principal("tester"), signer=None)
        assert SECRET not in json.dumps(result), result
        assert reg.REDACTED in json.dumps(result)


def test_the_login_throttle_counts_per_key_and_forgets() -> None:
    t = LoginThrottle(max_failures=3, window_s=10)
    keys = ["ip:1", "user:a"]
    for i in range(3):
        t.check(keys, now=i)
        t.failed(keys, now=i)
    with pytest.raises(ApiError) as limited:
        t.check(keys, now=3)
    assert limited.value.status == 429 and int(limited.value.headers["Retry-After"]) >= 7
    t.check(["ip:2", "user:b"], now=3)  # others are not affected
    t.check(keys, now=11)  # the first failure left the window
    t.succeeded(keys[:1])
    t.check(["ip:1"], now=3)


def test_cursors_must_have_the_shape_the_list_expects() -> None:
    good = encode_cursor({"t": "2026-01-02T03:04:05+00:00", "i": "run_1"})
    decoded = decode_cursor(good, text=("i",), times=("t",))
    assert decoded is not None and decoded["t"].year == 2026
    for bad in ({}, {"t": "x", "i": "a"}, {"t": "2026-01-02T03:04:05+00:00"}, {"t": 4, "i": "a"}):
        with pytest.raises(ApiError) as exc:
            decode_cursor(encode_cursor(bad), text=("i",), times=("t",))
        assert exc.value.status == 422
    with pytest.raises(ApiError):
        decode_cursor(base64.urlsafe_b64encode(b"[1]").decode(), text=("i",))
    assert decode_cursor(None) is None
