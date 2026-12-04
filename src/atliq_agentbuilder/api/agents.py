"""Spec agents: create, list, change, version, validate and export."""

from __future__ import annotations

from datetime import UTC
from typing import Annotated, Any

from fastapi import APIRouter, Query, Request, Response

from atliq_agentbuilder.api import schemas as sc
from atliq_agentbuilder.api.deps import DOCUMENT_BODY, CtxDep, error_responses
from atliq_agentbuilder.api.views import agent_version_view, agent_view
from atliq_agentbuilder.core.auth import ActorDep
from atliq_agentbuilder.core.errors import conflict, not_found
from atliq_agentbuilder.core.pagination import CursorParam, LimitParam, Page
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform import agents as agents_svc

router = APIRouter(prefix="/v1/agents", tags=["agents"])


async def _spec_agent(ctx: Any, s: Any, agent_id: str) -> m.Agent:
    agent = await repo.get_agent(s, agent_id)
    if agent is None:
        raise not_found("AGENT_NOT_FOUND", f"No agent '{agent_id}'")
    return agent


@router.post(
    "",
    response_model=sc.AgentRecord,
    status_code=201,
    summary="Create a spec agent",
    openapi_extra=DOCUMENT_BODY,
    responses=error_responses(401, 409, 422),
)
async def create_agent(request: Request, ctx: CtxDep, actor: ActorDep) -> sc.AgentRecord:
    """Creates version 1 from a document (`application/json` or `application/yaml`) and makes it live."""
    doc = await agents_svc.parse_document(request)
    agent = await agents_svc.create_spec_agent(ctx, doc, actor.name)
    async with ctx.db.session() as s:
        version = await repo.get_agent_version(s, agent.id, agent.live_version)
    return agent_view(agent, version)


@router.get("", response_model=Page[sc.AgentRecord], summary="List agents", responses=error_responses(401))
async def list_agents(
    ctx: CtxDep, actor: ActorDep, limit: LimitParam = 50, cursor: CursorParam = None
) -> Page[sc.AgentRecord]:
    """Spec agents and code project agents, with the status of their last run."""
    async with ctx.db.session() as s:
        rows, nxt = await repo.list_agents(s, limit, cursor)
    return Page[sc.AgentRecord](data=[agent_view(a, None, r) for a, r in rows], next_cursor=nxt)


@router.post(
    "/validate",
    response_model=sc.ValidationResult,
    summary="Validate a document without saving",
    openapi_extra=DOCUMENT_BODY,
    responses=error_responses(401, 422),
)
async def validate_agent(request: Request, ctx: CtxDep, actor: ActorDep) -> sc.ValidationResult:
    """Always answers 200 with a report: `valid`, `errors` and `warnings` with the `path` of each problem."""
    doc = await agents_svc.parse_document(request)
    async with ctx.db.session() as s:
        return await agents_svc.validate_document(ctx, s, doc)


@router.get(
    "/{agent_id}", response_model=sc.AgentRecord, summary="Get an agent", responses=error_responses(401, 404)
)
async def get_agent(agent_id: str, ctx: CtxDep, actor: ActorDep) -> sc.AgentRecord:
    """With the live document for spec agents."""
    async with ctx.db.session() as s:
        agent = await _spec_agent(ctx, s, agent_id)
        version = (
            await repo.get_agent_version(s, agent.id, agent.live_version) if agent.source == "spec" else None
        )
        last = await repo.last_run_of(s, agent.id)
    return agent_view(agent, version, last)


@router.put(
    "/{agent_id}",
    response_model=sc.AgentRecord,
    summary="Replace the document",
    openapi_extra=DOCUMENT_BODY,
    responses=error_responses(401, 404, 409, 422),
)
async def replace_agent(
    agent_id: str,
    request: Request,
    ctx: CtxDep,
    actor: ActorDep,
    note: Annotated[str | None, Query(max_length=500)] = None,
) -> sc.AgentRecord:
    """Creates the next version and **makes it live immediately**. Code project agents answer 409 `NOT_A_SPEC_AGENT`."""
    doc = await agents_svc.parse_document(request)
    agent, version = await agents_svc.replace_spec_agent(ctx, agent_id, doc, actor.name, note)
    return agent_view(agent, version)


@router.delete(
    "/{agent_id}",
    status_code=204,
    summary="Delete an agent (soft delete)",
    responses=error_responses(401, 404),
)
async def delete_agent(agent_id: str, ctx: CtxDep, actor: ActorDep) -> Response:
    from datetime import datetime

    async with ctx.db.session() as s:
        agent = await _spec_agent(ctx, s, agent_id)
        agent.deleted_at = datetime.now(UTC)
    return Response(status_code=204)


@router.get(
    "/{agent_id}/versions",
    response_model=Page[sc.AgentVersionRecord],
    summary="Version history",
    responses=error_responses(401, 404),
)
async def list_versions(agent_id: str, ctx: CtxDep, actor: ActorDep) -> Page[sc.AgentVersionRecord]:
    async with ctx.db.session() as s:
        agent = await _spec_agent(ctx, s, agent_id)
        rows = await repo.list_agent_versions(s, agent_id)
    return Page[sc.AgentVersionRecord](data=[agent_version_view(r, agent.live_version) for r in rows])


@router.get(
    "/{agent_id}/versions/{version}",
    response_model=sc.AgentVersionRecord,
    summary="One version",
    responses=error_responses(401, 404),
)
async def get_version(agent_id: str, version: int, ctx: CtxDep, actor: ActorDep) -> sc.AgentVersionRecord:
    async with ctx.db.session() as s:
        agent = await _spec_agent(ctx, s, agent_id)
        row = await repo.get_agent_version(s, agent_id, version)
    if row is None:
        raise not_found("VERSION_NOT_FOUND", f"Agent '{agent_id}' has no version {version}")
    return agent_version_view(row, agent.live_version)


@router.post(
    "/{agent_id}/rollback",
    response_model=sc.AgentRecord,
    summary="Roll back to an earlier version",
    responses=error_responses(401, 404, 409, 422),
)
async def rollback(agent_id: str, body: sc.RollbackIn, ctx: CtxDep, actor: ActorDep) -> sc.AgentRecord:
    """Creates a new version equal to an earlier one and makes it live."""
    async with ctx.db.session() as s:
        agent = await _spec_agent(ctx, s, agent_id)
        if agent.source != "spec":
            raise conflict(
                "NOT_A_SPEC_AGENT",
                f"Agent '{agent_id}' is a code project: roll back its project version instead",
            )
        old = await repo.get_agent_version(s, agent_id, body.version)
        if old is None:
            raise not_found("VERSION_NOT_FOUND", f"Agent '{agent_id}' has no version {body.version}")
        doc = old.definition
    agent, version = await agents_svc.replace_spec_agent(
        ctx, agent_id, doc, actor.name, f"Rollback to version {body.version}"
    )
    return agent_view(agent, version)


@router.post(
    "/{agent_id}/export",
    summary="Export a spec agent as a code project",
    response_class=Response,
    responses={
        200: {
            "description": "A zip of a complete project repository.",
            "content": {"application/zip": {"schema": {"type": "string", "format": "binary"}}},
        },
        **error_responses(401, 404, 409, 422),
    },
)
async def export_agent(
    agent_id: str,
    ctx: CtxDep,
    actor: ActorDep,
    version: Annotated[int | None, Query(ge=1, description="Default: the live version.")] = None,
    include_run_samples: Annotated[
        bool, Query(description="Seed tests/evals/dataset.jsonl with the inputs of recent succeeded runs.")
    ] = False,
) -> Response:
    """The project is rendered by the SDK (`render_agent_project`); secret values are never exported."""
    from atliq_agentbuilder.export.agent_export import export_agent as build_export

    data, filename = await build_export(ctx, agent_id, version, include_run_samples)
    return Response(
        content=data,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
