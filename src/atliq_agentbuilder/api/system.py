"""Health, version, console session, model aliases and budget windows."""

from __future__ import annotations

import asyncio
import secrets
from datetime import UTC, datetime

from atliq.version import __version__ as sdk_version
from fastapi import APIRouter, Request, Response

from atliq_agentbuilder import __version__
from atliq_agentbuilder.api import schemas as sc
from atliq_agentbuilder.api.deps import CtxDep, error_responses
from atliq_agentbuilder.core.auth import SESSION_TTL_S, ActorDep, check_password
from atliq_agentbuilder.core.crypto import sign_session, verify_session
from atliq_agentbuilder.core.errors import ApiError, unauthorized
from atliq_agentbuilder.core.pagination import Page
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform.ledger import budget_windows
from atliq_agentbuilder.platform.tool_registry import MCP_REVISIONS

PING_TIMEOUT_S = 4.0

router = APIRouter()


@router.get(
    "/health", response_model=sc.Health, tags=["system"], summary="Health", responses=error_responses(503)
)
async def health(ctx: CtxDep) -> sc.Health:
    """Unauthenticated. Checks the database."""
    try:
        await asyncio.wait_for(ctx.db.ping(), timeout=PING_TIMEOUT_S)
    except Exception as exc:
        raise ApiError(503, "DATABASE_UNAVAILABLE", "The database is not reachable") from exc
    return sc.Health(status="ok", version=__version__)


@router.get(
    "/v1/version",
    response_model=sc.VersionInfo,
    tags=["system"],
    summary="Version",
    responses=error_responses(401),
)
async def version(ctx: CtxDep, actor: ActorDep) -> sc.VersionInfo:
    return sc.VersionInfo(
        version=__version__,
        sdk_version=sdk_version,
        mcp_revisions=list(MCP_REVISIONS),
        llm_mode=ctx.settings.llm_mode,
    )


# ------------------------------------------------------------------------------------------ console session


@router.post(
    "/auth/login",
    response_model=sc.SessionInfo,
    tags=["auth"],
    summary="Log in to the console",
    responses=error_responses(401, 422, 429),
)
async def login(body: sc.LoginIn, request: Request, ctx: CtxDep, response: Response) -> sc.SessionInfo:
    """Checks `UI_USER` and `UI_PASSWORD` and sets the `atliq_session` cookie (HTTP only, same site)."""
    if ctx.settings.platform_login_url:
        raise ApiError(
            403, "FORBIDDEN", "Sign in at the platform: this console has no sign-in of its own here"
        )
    keys = [f"ip:{request.client.host if request.client else '-'}", f"user:{body.user.lower()}"]
    ctx.login_throttle.check(keys)
    if not check_password(ctx.settings, body.user, body.password):
        ctx.login_throttle.failed(keys)
        raise unauthorized("Wrong user or password")
    ctx.login_throttle.succeeded(keys[:1])
    token = sign_session(
        ctx.secret_box.signing_key("session"),
        {"user": ctx.settings.ui_user, "sid": secrets.token_hex(16)},
        SESSION_TTL_S,
    )
    response.set_cookie(
        ctx.settings.session_cookie_name,
        token,
        max_age=SESSION_TTL_S,
        httponly=True,
        samesite="strict",
        secure=ctx.settings.cookie_secure,
        path=ctx.settings.cookie_path,
    )
    return sc.SessionInfo(user=ctx.settings.ui_user, roles=list(ctx.settings.ui_roles))


@router.post("/auth/logout", status_code=204, tags=["auth"], summary="Log out of the console")
async def logout(request: Request, ctx: CtxDep, response: Response) -> Response:
    """Ends the session: the cookie is cleared and the session is refused from now on, also when its cookie was copied."""
    cookie = request.cookies.get(ctx.settings.session_cookie_name)
    body = verify_session(ctx.secret_box.signing_key("session"), cookie) if cookie else None
    if body is not None and isinstance(body.get("sid"), str):
        async with ctx.db.session() as s:
            await repo.revoke_session(s, body["sid"], datetime.fromtimestamp(float(body.get("exp", 0)), UTC))
    response.delete_cookie(
        ctx.settings.session_cookie_name,
        path=ctx.settings.cookie_path,
        httponly=True,
        samesite="strict",
        secure=ctx.settings.cookie_secure,
    )
    response.status_code = 204
    return response


@router.get(
    "/auth/me",
    response_model=sc.SessionInfo,
    tags=["auth"],
    summary="The signed-in account",
    responses=error_responses(401),
)
async def me(request: Request, ctx: CtxDep, actor: ActorDep) -> sc.SessionInfo:
    """`{user, roles}` of the console session (or of the API key used)."""
    return sc.SessionInfo(user=actor.name, roles=list(actor.roles))


# ------------------------------------------------------------------------------------------ models and budgets


@router.get(
    "/v1/models",
    response_model=Page[sc.ModelInfo],
    tags=["models"],
    summary="Model aliases",
    responses=error_responses(401),
)
async def list_models(ctx: CtxDep, actor: ActorDep) -> Page[sc.ModelInfo]:
    """The configured aliases with their prices. Keys are never returned."""
    out: list[sc.ModelInfo] = []
    for alias, cfg in sorted(ctx.models.aliases.items()):
        provider = ctx.models.effective_provider(cfg)
        name = ctx.models.model_name(alias)
        price = ctx.prices.price_of(name)
        out.append(
            sc.ModelInfo(
                alias=alias,
                provider=provider,
                configured_provider=cfg.provider,
                model=name,
                base_url=cfg.base_url or None,
                temperature=cfg.temperature,
                max_tokens=cfg.max_tokens,
                timeout_s=cfg.timeout_s,
                supports_json_schema=cfg.supports_json_schema,
                fallback=list(cfg.fallback),
                price=sc.PriceInfo(input_per_million=price[0], output_per_million=price[1], currency=price[2])
                if price
                else None,
            )
        )
    return Page[sc.ModelInfo](data=out)


@router.get(
    "/v1/budgets",
    response_model=Page[sc.BudgetWindow],
    tags=["models"],
    summary="Budget windows with usage",
    responses=error_responses(401),
)
async def list_budgets(ctx: CtxDep, actor: ActorDep) -> Page[sc.BudgetWindow]:
    """Every window a live agent declares (`spec.budget.windows`) with the usage of its current bucket."""
    async with ctx.db.session() as s:
        rows = await budget_windows(s)
    return Page[sc.BudgetWindow](data=[sc.BudgetWindow.model_validate(r) for r in rows])
