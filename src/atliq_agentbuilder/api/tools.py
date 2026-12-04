"""Tools and secrets."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from atliq.agents.context import Principal
from atliq.agents.principal import PrincipalSigner
from fastapi import APIRouter, Response

from atliq_agentbuilder.api import schemas as sc
from atliq_agentbuilder.api.deps import CtxDep, error_responses
from atliq_agentbuilder.api.views import tool_view
from atliq_agentbuilder.core.auth import ActorDep
from atliq_agentbuilder.core.errors import conflict, not_found, validation
from atliq_agentbuilder.core.ids import new_id
from atliq_agentbuilder.core.pagination import CursorParam, LimitParam, Page
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform import tool_registry as reg

router = APIRouter(prefix="/v1/tools", tags=["tools"])
secrets_router = APIRouter(prefix="/v1/secrets", tags=["secrets"])


async def _get(ctx: Any, name: str) -> m.Tool:
    async with ctx.db.session() as s:
        row = await repo.get_tool(s, name)
    if row is None:
        raise not_found("TOOL_NOT_FOUND", f"No tool '{name}'")
    return row


async def _discover(ctx: Any, config: dict[str, Any], tool: str | None) -> list[dict[str, Any]]:
    secrets = await ctx.secrets.load(sorted(reg.secret_refs(config)))
    found = await reg.discover_mcp(
        config["url"], config.get("headers"), secrets, timeout_s=float(config.get("timeout_s") or 15.0)
    )
    if tool is not None and tool not in {d["name"] for d in found}:
        raise validation(
            f"The MCP server has no tool '{tool}'",
            [
                {
                    "path": "config.tool",
                    "message": f"not one of: {', '.join(d['name'] for d in found) or '(none)'}",
                }
            ],
            code="UNKNOWN_MCP_TOOL",
        )
    return found


@router.post(
    "",
    response_model=sc.ToolRecord,
    status_code=201,
    summary="Register a tool",
    responses=error_responses(401, 409, 422, 502),
)
async def create_tool(body: sc.ToolIn, ctx: CtxDep, actor: ActorDep) -> sc.ToolRecord:
    """`rest`, `mcp` or `knowledge`. An MCP server is asked for its tools, which are stored in `discovered`."""
    problems = [{"path": f, "message": "is required"} for f in ("name", "type") if getattr(body, f) is None]
    if problems:
        raise validation("The tool definition is incomplete", problems)
    assert body.name is not None and body.type is not None
    config = reg.validate_config(body.type, body.config, body.input_schema)
    discovered = await _discover(ctx, config, config.get("tool")) if body.type == "mcp" else None
    now = datetime.now(UTC)
    async with ctx.db.session() as s:
        if await repo.get_tool(s, body.name) is not None:
            raise conflict(
                "TOOL_EXISTS", f"A tool '{body.name}' already exists: use PUT /v1/tools/{body.name}"
            )
        row = m.Tool(
            id=new_id("tool"),
            name=body.name,
            type=body.type,
            description=body.description,
            config=config,
            input_schema=body.input_schema,
            discovered=discovered,
            created_at=now,
            updated_at=now,
        )
        s.add(row)
        await s.flush()
    return tool_view(row)


@router.get("", response_model=Page[sc.ToolRecord], summary="List tools", responses=error_responses(401))
async def list_tools(
    ctx: CtxDep, actor: ActorDep, limit: LimitParam = 50, cursor: CursorParam = None
) -> Page[sc.ToolRecord]:
    async with ctx.db.session() as s:
        rows, nxt = await repo.list_tools(s, limit, cursor)
    return Page[sc.ToolRecord](data=[tool_view(r) for r in rows], next_cursor=nxt)


@router.get(
    "/{name}", response_model=sc.ToolRecord, summary="Get a tool", responses=error_responses(401, 404)
)
async def get_tool(name: str, ctx: CtxDep, actor: ActorDep) -> sc.ToolRecord:
    return tool_view(await _get(ctx, name))


@router.put(
    "/{name}",
    response_model=sc.ToolRecord,
    summary="Replace a tool",
    responses=error_responses(401, 404, 422, 502),
)
async def update_tool(name: str, body: sc.ToolIn, ctx: CtxDep, actor: ActorDep) -> sc.ToolRecord:
    """Replaces the configuration (the name and type cannot change). An MCP server is asked for its tools again."""
    current = await _get(ctx, name)
    if body.name is not None and body.name != name:
        raise validation("A tool cannot be renamed", [{"path": "name", "message": f"must be '{name}'"}])
    if body.type is not None and body.type != current.type:
        raise validation(
            "The type of a tool cannot change", [{"path": "type", "message": f"must be '{current.type}'"}]
        )
    config = reg.validate_config(current.type, body.config, body.input_schema)
    discovered = await _discover(ctx, config, config.get("tool")) if current.type == "mcp" else None
    async with ctx.db.session() as s:
        row = await repo.get_tool(s, name)
        assert row is not None
        row.description = body.description
        row.config = config
        row.input_schema = body.input_schema
        row.discovered = discovered
        row.updated_at = datetime.now(UTC)
        await s.flush()
    return tool_view(row)


@router.delete("/{name}", status_code=204, summary="Delete a tool", responses=error_responses(401, 404, 409))
async def delete_tool(name: str, ctx: CtxDep, actor: ActorDep) -> Response:
    """409 `TOOL_IN_USE` while the live version of an agent lists the tool."""
    row = await _get(ctx, name)
    async with ctx.db.session() as s:
        users = await _agents_using(s, row)
        if users:
            raise conflict("TOOL_IN_USE", f"Tool '{name}' is used by: {', '.join(users)}", {"agents": users})
        gone = await repo.get_tool(s, name)
        if gone is not None:
            await s.delete(gone)
    return Response(status_code=204)


async def _agents_using(s: Any, row: m.Tool) -> list[str]:
    from sqlalchemy import select

    names = set(reg.exposed_names(row))
    rows = (
        await s.execute(
            select(m.Agent.id, m.AgentVersion.definition)
            .join(
                m.AgentVersion,
                (m.AgentVersion.agent_id == m.Agent.id) & (m.AgentVersion.version == m.Agent.live_version),
            )
            .where(m.Agent.deleted_at.is_(None), m.Agent.source == "spec")
        )
    ).all()
    return sorted(
        a
        for a, doc in rows
        if names & {t for t in (doc.get("spec", {}).get("tools") or []) if isinstance(t, str)}
    )


@router.post(
    "/{name}/test",
    response_model=sc.ToolTestResult,
    summary="Call a tool once",
    responses=error_responses(401, 404, 422),
)
async def test_tool(name: str, body: sc.ToolTestIn, ctx: CtxDep, actor: ActorDep) -> sc.ToolTestResult:
    """One call with `args` (no retries). A failing tool is an answer: `ok: false` with the error. For an MCP server
    registered without `tool`, address one of its tools as `<registry name>.<tool name>` (the name a spec agent uses)."""
    async with ctx.db.session() as s:
        row = await repo.get_tool(s, name)
        remote: str | None = body.tool
        if row is None and "." in name:
            head, _, tail = name.partition(".")
            row = await repo.get_tool(s, head)
            if row is not None and row.type == "mcp":
                remote = tail
            else:
                row = None
    if row is None:
        raise not_found("TOOL_NOT_FOUND", f"No tool '{name}'")
    secrets = await ctx.secrets.load(sorted(reg.secret_refs(row.config)))
    builder = reg.ToolBuilder(secrets)
    try:
        tools = builder.build(row)
        if len(tools) != 1:
            wanted = f"{row.name}.{remote}" if remote else None
            chosen = next((t for t in tools if t.name == wanted), None)
            if chosen is None and remote:
                raise not_found("TOOL_NOT_FOUND", f"No tool '{row.name}.{remote}'")
            if chosen is None:
                raise validation(
                    "This MCP tool group exposes several tools: pass `tool`",
                    [
                        {
                            "path": "tool",
                            "message": "one of: " + ", ".join(t.name.split(".", 1)[-1] for t in tools),
                        }
                    ],
                )
            tools = [chosen]
        key = ctx.settings.principal_key_bytes
        result = await reg.call_once(
            tools[0],
            dict(body.args),
            principal=Principal(actor.name, roles=actor.roles),
            signer=PrincipalSigner(key) if key else None,
        )
    finally:
        await builder.close()
    return sc.ToolTestResult.model_validate({"attempts": 1, **result})


@router.post(
    "/{name}/refresh",
    response_model=sc.ToolRecord,
    summary="Re-discover the tools of an MCP server",
    responses=error_responses(401, 404, 422, 502),
)
async def refresh_tool(name: str, ctx: CtxDep, actor: ActorDep) -> sc.ToolRecord:
    row = await _get(ctx, name)
    if row.type != "mcp":
        raise validation("Only MCP tools can be refreshed", [{"path": "type", "message": "not an MCP tool"}])
    discovered = await _discover(ctx, row.config, row.config.get("tool"))
    async with ctx.db.session() as s:
        fresh = await repo.get_tool(s, name)
        assert fresh is not None
        fresh.discovered = discovered
        fresh.updated_at = datetime.now(UTC)
        await s.flush()
    return tool_view(fresh)


# ------------------------------------------------------------------------------------------ secrets


@secrets_router.put(
    "/{name}", response_model=sc.SecretInfo, summary="Write a secret", responses=error_responses(401, 422)
)
async def put_secret(name: str, body: sc.SecretIn, ctx: CtxDep, actor: ActorDep) -> sc.SecretInfo:
    """Write-only: the value is encrypted and can never be read back. Reference it as `{{ secrets.<name> }}` in tool configurations."""
    row = await ctx.secrets.put(name, body.value)
    return sc.SecretInfo(name=row.name, created_at=row.created_at, updated_at=row.updated_at)


@secrets_router.get(
    "", response_model=Page[sc.SecretInfo], summary="List secrets", responses=error_responses(401)
)
async def list_secrets(ctx: CtxDep, actor: ActorDep) -> Page[sc.SecretInfo]:
    """Names and times only."""
    rows = await ctx.secrets.list_rows()
    return Page[sc.SecretInfo](
        data=[sc.SecretInfo(name=r.name, created_at=r.created_at, updated_at=r.updated_at) for r in rows]
    )


@secrets_router.delete(
    "/{name}", status_code=204, summary="Delete a secret", responses=error_responses(401, 404)
)
async def delete_secret(name: str, ctx: CtxDep, actor: ActorDep) -> Response:
    await ctx.secrets.delete(name)
    return Response(status_code=204)
