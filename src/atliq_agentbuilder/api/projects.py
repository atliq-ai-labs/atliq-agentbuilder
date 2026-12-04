"""Code projects: upload, versions, build logs, rollback."""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, File, Form, Request, Response, UploadFile

from atliq_agentbuilder.api import schemas as sc
from atliq_agentbuilder.api.deps import CtxDep, error_responses
from atliq_agentbuilder.api.views import project_version_view, project_view
from atliq_agentbuilder.core.auth import ActorDep
from atliq_agentbuilder.core.errors import conflict, not_found, too_large, validation
from atliq_agentbuilder.core.ids import new_id
from atliq_agentbuilder.core.pagination import CursorParam, LimitParam, Page
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.projects.storage import SLUG_OK, inspect_archive

router = APIRouter(prefix="/v1/projects", tags=["projects"])


async def _project(s: Any, ref: str) -> m.Project:
    project = await repo.get_project(s, ref) or await repo.get_project_by_name(s, ref)
    if project is None:
        raise not_found("PROJECT_NOT_FOUND", f"No project '{ref}'")
    return project


@router.post(
    "",
    response_model=sc.ProjectRecord,
    status_code=202,
    summary="Upload a code project",
    responses=error_responses(401, 409, 413, 422),
)
async def upload_project(
    request: Request,
    ctx: CtxDep,
    actor: ActorDep,
    archive: Annotated[
        UploadFile, File(description="A zip with `atliq.toml`, `requirements.lock` and `src/`.")
    ],
    name: Annotated[
        str | None, Form(description="Defaults to the manifest's `project.name`; also the agent id.")
    ] = None,
) -> sc.ProjectRecord:
    """Stores the archive and queues a build: a virtual environment from the lock file and a dry import of the
    entrypoint. When the version is `ready` it becomes live and the project's agent is created or updated. Poll
    `GET /v1/projects/{id}/versions/{n}` for the status and the build log."""
    max_bytes = ctx.settings.project_max_upload_mb * 1024 * 1024
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > max_bytes + 1_048_576:
        raise too_large(
            f"The upload is over the {ctx.settings.project_max_upload_mb} MB limit", "ARCHIVE_TOO_LARGE"
        )
    if archive.size is not None and archive.size > max_bytes:
        raise too_large(
            f"The archive is over the {ctx.settings.project_max_upload_mb} MB limit", "ARCHIVE_TOO_LARGE"
        )
    data = await archive.read()
    info = inspect_archive(data, max_bytes)
    project_name = (name or info.manifest.project.name).strip()
    if not re.match(SLUG_OK, project_name):
        raise validation(
            "The project name is not valid",
            [{"path": "name", "message": "3 to 48 characters of a-z, 0-9 and '-'"}],
        )
    async with ctx.db.session() as s:
        clash = await repo.get_agent(s, project_name)
        if clash is not None and clash.source != "project":
            raise conflict("AGENT_EXISTS", f"A spec agent '{project_name}' already exists")
        project = await repo.get_project_by_name(s, project_name, include_deleted=True)
        now = datetime.now(UTC)
        if project is None:
            project = m.Project(
                id=new_id("prj"),
                name=project_name,
                description=info.manifest.project.description or None,
                created_at=now,
                updated_at=now,
            )
            s.add(project)
            await s.flush()
        else:
            project.deleted_at = None
            project.description = info.manifest.project.description or project.description
            project.updated_at = now
        existing = await repo.project_versions(s, project.id)
        version = max((v.version for v in existing), default=0) + 1
        path = ctx.storage.write_archive(project_name, version, data)
        pv = m.ProjectVersion(
            project_id=project.id,
            version=version,
            status="queued",
            manifest=info.manifest.model_dump(mode="json"),
            archive_path=str(path),
            archive_sha256=info.sha256,
            build_log="",
            created_by=actor.name,
            created_at=now,
        )
        s.add(pv)
        await s.flush()
    ctx.builder.submit(project.id, version, info.prefix)
    return project_view(project, None, pv)


@router.get(
    "", response_model=Page[sc.ProjectRecord], summary="List projects", responses=error_responses(401)
)
async def list_projects(
    ctx: CtxDep, actor: ActorDep, limit: LimitParam = 50, cursor: CursorParam = None
) -> Page[sc.ProjectRecord]:
    async with ctx.db.session() as s:
        rows, nxt = await repo.list_projects(s, limit, cursor)
        out = []
        for p in rows:
            versions = await repo.project_versions(s, p.id)
            out.append(project_view(p, versions))
    return Page[sc.ProjectRecord](data=out, next_cursor=nxt)


@router.get(
    "/{project_id}",
    response_model=sc.ProjectRecord,
    summary="Get a project with its versions",
    responses=error_responses(401, 404),
)
async def get_project(project_id: str, ctx: CtxDep, actor: ActorDep) -> sc.ProjectRecord:
    async with ctx.db.session() as s:
        project = await _project(s, project_id)
        versions = await repo.project_versions(s, project.id)
    return project_view(project, versions)


@router.delete(
    "/{project_id}",
    status_code=204,
    summary="Delete a project (soft delete)",
    responses=error_responses(401, 404),
)
async def delete_project(project_id: str, ctx: CtxDep, actor: ActorDep) -> Response:
    async with ctx.db.session() as s:
        project = await _project(s, project_id)
        now = datetime.now(UTC)
        project.deleted_at = now
        agent = await repo.get_agent(s, project.name)
        if agent is not None and agent.project_id == project.id:
            agent.deleted_at = now
    return Response(status_code=204)


@router.get(
    "/{project_id}/versions",
    response_model=Page[sc.ProjectVersionRecord],
    summary="Versions",
    responses=error_responses(401, 404),
)
async def list_versions(project_id: str, ctx: CtxDep, actor: ActorDep) -> Page[sc.ProjectVersionRecord]:
    async with ctx.db.session() as s:
        project = await _project(s, project_id)
        versions = await repo.project_versions(s, project.id)
    return Page[sc.ProjectVersionRecord](
        data=[project_version_view(v, project.live_version, with_log=False) for v in versions]
    )


@router.get(
    "/{project_id}/versions/{version}",
    response_model=sc.ProjectVersionRecord,
    summary="One version with its build log",
    responses=error_responses(401, 404),
)
async def get_version(project_id: str, version: int, ctx: CtxDep, actor: ActorDep) -> sc.ProjectVersionRecord:
    async with ctx.db.session() as s:
        project = await _project(s, project_id)
        pv = await s.get(m.ProjectVersion, (project.id, version))
    if pv is None:
        raise not_found("VERSION_NOT_FOUND", f"Project '{project_id}' has no version {version}")
    return project_version_view(pv, project.live_version)


@router.post(
    "/{project_id}/rollback",
    response_model=sc.ProjectRecord,
    summary="Make an earlier ready version live",
    responses=error_responses(401, 404, 409, 422),
)
async def rollback(project_id: str, body: sc.RollbackIn, ctx: CtxDep, actor: ActorDep) -> sc.ProjectRecord:
    async with ctx.db.session() as s:
        project = await _project(s, project_id)
        pv = await s.get(m.ProjectVersion, (project.id, body.version))
        if pv is None:
            raise not_found("VERSION_NOT_FOUND", f"Project '{project_id}' has no version {body.version}")
        if pv.status != "ready":
            raise conflict(
                "VERSION_NOT_READY",
                f"Version {body.version} is {pv.status}: only a ready version can be made live",
            )
        project.live_version = body.version
        project.updated_at = datetime.now(UTC)
        agent = await repo.get_agent(s, project.name)
        if agent is not None and agent.project_id == project.id:
            agent.live_version = body.version
            agent.updated_at = project.updated_at
        versions = await repo.project_versions(s, project.id)
    return project_view(project, versions)
