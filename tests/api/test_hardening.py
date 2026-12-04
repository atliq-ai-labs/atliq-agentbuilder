"""Cursors of the wrong shape, the console session (logout and throttling), database outages and the tool test names."""

from __future__ import annotations

import asyncio
import base64
import json
from typing import Any

import httpx
import pytest
from sqlalchemy import exc as sa_exc

from atliq_agentbuilder.api import system
from atliq_agentbuilder.db import repositories as repo


def cursor_of(payload: Any) -> str:
    return base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")


@pytest.mark.parametrize("path", ["/v1/agents", "/v1/runs", "/v1/approvals", "/v1/tools", "/v1/projects"])
@pytest.mark.parametrize(
    "cursor",
    ["e30", cursor_of({"n": 1, "i": 2}), cursor_of({"t": "not a time", "i": "x"}), cursor_of([1, 2]), cursor_of({"t": 5, "i": None}), "garbage"],
)
async def test_a_cursor_of_the_wrong_shape_is_a_validation_error(api: httpx.AsyncClient, path: str, cursor: str) -> None:
    r = await api.get(path, params={"cursor": cursor})
    assert r.status_code == 422, (path, cursor, r.text)
    assert r.json()["error"]["details"][0]["message"] == "unknown cursor"


async def test_logout_ends_the_session_even_for_a_copied_cookie(platform: Any) -> None:
    async with platform.client(None) as c:
        login = await c.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})
        assert login.status_code == 200
        token = c.cookies["atliq_session"]
        assert (await c.get("/auth/me")).status_code == 200
        out = await c.post("/auth/logout")
        assert out.status_code == 204
        cleared = out.headers["set-cookie"].lower()
        assert "samesite=strict" in cleared and "httponly" in cleared  # the same attributes as the login cookie
    async with platform.client(None, cookies={"atliq_session": token}) as copy:
        assert (await copy.get("/auth/me")).status_code == 401
        assert (await copy.get("/v1/agents")).status_code == 401
    async with platform.client(None) as again:  # a new login is a new session
        assert (await again.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})).status_code == 200
        assert (await again.get("/auth/me")).status_code == 200


async def test_repeated_failed_logins_are_throttled(platform: Any) -> None:
    async with platform.client(None) as c:
        codes = [(await c.post("/auth/login", json={"user": "admin", "password": f"wrong-{i}"})).status_code for i in range(12)]
        assert codes[:10] == [401] * 10 and codes[10:] == [429, 429]
        limited = await c.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})
        assert limited.status_code == 429 and limited.json()["error"]["code"] == "RATE_LIMITED" and int(limited.headers["retry-after"]) > 0


async def test_a_successful_login_resets_the_count(platform: Any) -> None:
    async with platform.client(None) as c:
        for i in range(5):
            assert (await c.post("/auth/login", json={"user": "someone", "password": f"wrong-{i}"})).status_code == 401
        assert (await c.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})).status_code == 200
        for i in range(9):
            assert (await c.post("/auth/login", json={"user": "someone-else", "password": f"wrong-{i}"})).status_code == 401


async def test_health_answers_503_when_the_database_does_not_answer(platform: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    async def hang() -> bool:
        await asyncio.sleep(60)
        return True

    monkeypatch.setattr(platform.ctx.db, "ping", hang)
    monkeypatch.setattr(system, "PING_TIMEOUT_S", 0.3)
    async with platform.client(None) as c:
        r = await asyncio.wait_for(c.get("/health"), timeout=10)
    assert r.status_code == 503 and r.json()["error"]["code"] == "DATABASE_UNAVAILABLE"


async def test_a_lost_database_connection_is_a_503_on_every_route(platform: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    async def lost(*args: Any, **kwargs: Any) -> Any:
        raise sa_exc.OperationalError("SELECT 1", {}, Exception("connection refused"))

    monkeypatch.setattr(repo, "list_agents", lost)
    async with platform.client() as c:
        r = await c.get("/v1/agents")
    assert r.status_code == 503 and r.json()["error"]["code"] == "DATABASE_UNAVAILABLE"


async def test_an_mcp_tool_is_tested_by_the_name_a_spec_agent_uses(api: httpx.AsyncClient, tools_server: Any) -> None:
    made = await api.post("/v1/tools", json={"name": "ext", "type": "mcp", "config": {"url": f"{tools_server.url}/mcp"}})
    assert made.status_code == 201, made.text
    args = {"args": {"a": 1, "b": 2}}
    dotted = await api.post("/v1/tools/ext.add/test", json=args)
    assert dotted.status_code == 200 and dotted.json()["ok"] is True, dotted.text
    assert (await api.post("/v1/tools/ext/test", json={**args, "tool": "add"})).json()["ok"] is True  # the older form still works
    assert (await api.post("/v1/tools/ext.nothing/test", json=args)).status_code == 404
    assert (await api.post("/v1/tools/ghost.add/test", json=args)).status_code == 404
    assert (await api.post("/v1/tools/ext/test", json=args)).status_code == 422  # several tools: name one
