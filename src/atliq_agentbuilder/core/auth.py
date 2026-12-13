"""Authentication: API keys (``Authorization: Bearer``) and the console session cookie.

A key's name is its identity and its roles are used when it decides approvals. The console has one account
(``UI_USER``, ``UI_PASSWORD``) whose roles come from ``UI_ROLES``; a session cookie authorizes the same
``/v1`` calls as a key.
"""

from __future__ import annotations

import hmac
import time
from collections import deque
from dataclasses import dataclass
from typing import Annotated, Literal
from urllib.parse import urlsplit

from atliq.agents import verify_principal
from atliq.errors import InvalidPrincipal
from fastapi import Depends, Request
from fastapi.security import APIKeyCookie, HTTPAuthorizationCredentials, HTTPBearer

from atliq_agentbuilder.config import Settings
from atliq_agentbuilder.core.crypto import SecretBox, verify_session
from atliq_agentbuilder.core.errors import ApiError, unauthorized
from atliq_agentbuilder.db import repositories as repo

SESSION_COOKIE = "atliq_session"
PLATFORM_COOKIE = "atliq_session"  # the platform's sign-in cookie (same name, another format and issuer)
PLATFORM_ISSUER = "atliq-platform"
SESSION_TTL_S = 12 * 3600
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})

bearer_scheme = HTTPBearer(auto_error=False, description="An API key from `API_KEYS`.", scheme_name="ApiKey")
cookie_scheme = APIKeyCookie(
    name=SESSION_COOKIE, auto_error=False, description="The console session.", scheme_name="ConsoleSession"
)


@dataclass(frozen=True)
class Actor:
    """Who is calling: an API key (``kind="key"``), the console account (``kind="session"``) or a platform sign-in
    (``kind="platform"``: the name and roles come from the signed cookie)."""

    name: str
    roles: tuple[str, ...] = ()
    kind: Literal["key", "session", "platform"] = "key"
    session_id: str | None = None
    session_exp: float | None = None


LOGIN_MAX_FAILURES = 10
LOGIN_WINDOW_S = 300.0


class LoginThrottle:
    """Failed console logins per client address and per user name: after ``LOGIN_MAX_FAILURES`` within
    ``LOGIN_WINDOW_S`` further attempts get 429 until the oldest failure leaves the window. Kept in memory,
    so each service process counts for itself."""

    def __init__(self, max_failures: int = LOGIN_MAX_FAILURES, window_s: float = LOGIN_WINDOW_S) -> None:
        self.max_failures = max_failures
        self.window_s = window_s
        self._failures: dict[str, deque[float]] = {}

    def _recent(self, key: str, now: float) -> deque[float]:
        q = self._failures.get(key)
        if q is None:
            return deque()
        while q and q[0] <= now - self.window_s:
            q.popleft()
        if not q:
            del self._failures[key]
        return q

    def check(self, keys: list[str], now: float | None = None) -> None:
        now = time.monotonic() if now is None else now
        wait = 0.0
        for key in keys:
            q = self._recent(key, now)
            if len(q) >= self.max_failures:
                wait = max(wait, q[0] + self.window_s - now)
        if wait > 0:
            retry = str(int(wait) + 1)
            raise ApiError(
                429,
                "RATE_LIMITED",
                "Too many failed sign-in attempts; try again later",
                headers={"Retry-After": retry},
            )

    def failed(self, keys: list[str], now: float | None = None) -> None:
        now = time.monotonic() if now is None else now
        if len(self._failures) > 10_000:
            self._failures.clear()
        for key in keys:
            self._recent(key, now)
            self._failures.setdefault(key, deque()).append(now)

    def succeeded(self, keys: list[str]) -> None:
        for key in keys:
            self._failures.pop(key, None)


def check_password(settings: Settings, user: str, password: str) -> bool:
    ok_user = hmac.compare_digest(user.encode(), settings.ui_user.encode())
    ok_pass = hmac.compare_digest(password.encode(), settings.ui_password.encode())
    return ok_user and ok_pass


def authenticate(
    settings: Settings,
    secret_box: SecretBox,
    authorization: str | None,
    cookie: str | None,
    platform_cookie: str | None = None,
) -> Actor | None:
    """An API key, else the platform cookie (when ``PLATFORM_SESSION_KEY`` is set), else the console's own cookie."""
    if authorization:
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() == "bearer" and token:
            for key in settings.api_keys:
                if hmac.compare_digest(key.key.encode(), token.strip().encode()):
                    return Actor(key.name, key.roles, "key")
        return None
    platform_key = settings.platform_key_bytes
    if platform_cookie and platform_key:
        try:
            principal = verify_principal(
                platform_cookie, platform_key, max_age_s=SESSION_TTL_S, issuer=PLATFORM_ISSUER
            )
        except InvalidPrincipal:
            pass
        else:
            return Actor(principal.id, tuple(principal.roles), "platform")
    if cookie and not settings.platform_login_url:  # behind the platform its sign-in is the only one
        body = verify_session(secret_box.signing_key("session"), cookie)
        if body is not None and body.get("user") == settings.ui_user:
            sid = body.get("sid")
            if isinstance(sid, str) and sid:  # a token without a session id cannot be revoked and is refused
                return Actor(settings.ui_user, settings.ui_roles, "session", sid, float(body.get("exp", 0)))
    return None


def csrf_ok(request: Request) -> bool:
    """A state-changing request that rides on a platform cookie must be one a page of this origin made: it carries
    ``X-Requested-By`` (a custom header cannot be sent cross-site without a preflight) or its ``Origin`` is this host."""
    if request.headers.get("x-requested-by", "").strip():
        return True
    origin = request.headers.get("origin")
    if not origin:
        return False
    netloc = urlsplit(origin).netloc.lower()
    hosts = {request.headers.get("host", "").lower(), request.headers.get("x-forwarded-host", "").lower()}
    return bool(netloc) and netloc in hosts


async def resolve_actor(request: Request) -> Actor | None:
    """The caller of a request, or None (revoked sessions count as nobody). Does not apply the CSRF rule."""
    ctx = request.app.state.ctx
    cookies = request.cookies
    actor = authenticate(
        ctx.settings,
        ctx.secret_box,
        request.headers.get("authorization"),
        cookies.get(ctx.settings.session_cookie_name),
        cookies.get(PLATFORM_COOKIE),
    )
    if actor is not None and actor.kind == "session" and actor.session_id is not None:
        async with ctx.db.session() as s:
            if await repo.session_revoked(s, actor.session_id):
                return None
    return actor


async def get_actor(
    request: Request,
    _bearer: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer_scheme)] = None,
    _cookie: Annotated[str | None, Depends(cookie_scheme)] = None,
) -> Actor:
    """Dependency of every ``/v1`` route: the caller, or 401 (403 for a platform cookie without the CSRF proof)."""
    actor = await resolve_actor(request)
    if actor is None:
        raise unauthorized()
    if actor.kind == "platform" and request.method not in SAFE_METHODS and not csrf_ok(request):
        raise ApiError(
            403,
            "FORBIDDEN",
            "State-changing requests made with the platform session need an X-Requested-By header",
        )
    request.state.key_name = actor.name
    return actor


ActorDep = Annotated[Actor, Depends(get_actor)]
