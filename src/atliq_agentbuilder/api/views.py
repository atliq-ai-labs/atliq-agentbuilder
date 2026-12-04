"""Database rows as API objects (the shapes of ``atliq.agents.client``)."""

from __future__ import annotations

from typing import Any

from atliq_agentbuilder.api import schemas as sc
from atliq_agentbuilder.db import models as m


def agent_view(
    agent: m.Agent, version: m.AgentVersion | None = None, last_run: m.Run | None = None
) -> sc.AgentRecord:
    return sc.AgentRecord(
        id=agent.id,
        name=agent.name,
        description=agent.description,
        live_version=agent.live_version,
        source=agent.source,  # type: ignore[arg-type]
        project_id=agent.project_id,
        definition=version.definition if version is not None else None,
        last_run_status=last_run.status if last_run is not None else None,  # type: ignore[arg-type]
        last_run_id=last_run.id if last_run is not None else None,
        last_run_at=last_run.created_at if last_run is not None else None,
        created_at=agent.created_at,
        updated_at=agent.updated_at,
    )


def agent_version_view(row: m.AgentVersion, live_version: int | None = None) -> sc.AgentVersionRecord:
    return sc.AgentVersionRecord(
        agent_id=row.agent_id,
        version=row.version,
        definition=row.definition,
        note=row.note,
        created_by=row.created_by,
        created_at=row.created_at,
        live=live_version == row.version,
    )


def run_view(run: m.Run) -> sc.RunRecord:
    return sc.RunRecord(
        id=run.id,
        agent_id=run.agent_id,
        source=run.source,  # type: ignore[arg-type]
        version=run.version,
        status=run.status,  # type: ignore[arg-type]
        input=run.input,
        output=run.output,
        error=run.error,
        principal=run.principal or {},
        current_step=run.current_step,
        step_count=run.step_count,
        usage=sc.Usage(
            input_tokens=run.prompt_tokens,
            output_tokens=run.completion_tokens,
            model_calls=run.llm_calls,
            tool_calls=run.tool_calls,
        ),
        cost=float(run.cost),
        guardrails=list(run.guardrail_results or []),
        active_ms=run.active_ms,
        metadata=dict(run.metadata_ or {}),
        conversation_id=run.conversation_id,
        trace_id=run.trace_id,
        created_by=run.created_by,
        created_at=run.created_at,
        started_at=run.started_at,
        finished_at=run.finished_at,
        project_version=run.project_version,
    )


def approval_view(row: m.Approval, run: m.Run | None = None) -> sc.ApprovalRecord:
    decisions = [sc.DecisionEntry.model_validate(d) for d in (row.decisions or [])]
    return sc.ApprovalRecord(
        id=row.id,
        run_id=row.run_id,
        agent_id=run.agent_id if run is not None else None,
        step_id=row.step_id,
        kind=row.kind,  # type: ignore[arg-type]
        status=row.status,  # type: ignore[arg-type]
        title=row.title,
        summary=row.summary,
        payload=row.payload,
        editable=list(row.editable or []),
        evidence=row.evidence,
        approvals_required=row.approvals_required,
        roles=list(row.roles or []),
        separation_of_duties=row.separation_of_duties,
        decisions=decisions,
        decided_by=_unique(d.approver for d in decisions),
        decision_comment=row.decision_comment,
        decided_payload=row.decided_payload,
        policy=sc.PolicyOutcome(
            approvals_required=row.approvals_required,
            roles=list(row.roles or []),
            separation_of_duties=row.separation_of_duties,
            expires_at=row.expires_at,
            editable=list(row.editable or []),
        ),
        requested_by=((run.principal or {}).get("id") if run is not None else None),
        expires_at=row.expires_at,
        created_at=row.created_at,
        decided_at=row.decided_at,
    )


def _unique(items: Any) -> list[str]:
    out: list[str] = []
    for item in items:
        if item not in out:
            out.append(item)
    return out


def tool_view(row: m.Tool) -> sc.ToolRecord:
    return sc.ToolRecord(
        id=row.id,
        name=row.name,
        type=row.type,  # type: ignore[arg-type]
        description=row.description,
        config=row.config,
        input_schema=row.input_schema,
        discovered=row.discovered,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def project_version_view(
    row: m.ProjectVersion, live_version: int | None = None, *, with_log: bool = True
) -> sc.ProjectVersionRecord:
    return sc.ProjectVersionRecord(
        project_id=row.project_id,
        version=row.version,
        status=row.status,  # type: ignore[arg-type]
        manifest=row.manifest,
        archive_sha256=row.archive_sha256,
        build_log=row.build_log if with_log else None,
        error=row.error,
        created_by=row.created_by,
        created_at=row.created_at,
        built_at=row.built_at,
        live=live_version == row.version,
    )


def project_view(
    project: m.Project, versions: list[m.ProjectVersion] | None = None, newest: m.ProjectVersion | None = None
) -> sc.ProjectRecord:
    latest = newest or (max(versions, key=lambda v: v.version) if versions else None)
    return sc.ProjectRecord(
        id=project.id,
        name=project.name,
        description=project.description,
        live_version=project.live_version,
        build_status=latest.status if latest is not None else None,  # type: ignore[arg-type]
        version=latest.version if latest is not None else None,
        status=latest.status if latest is not None else None,
        versions=[project_version_view(v, project.live_version, with_log=False) for v in versions]
        if versions is not None
        else None,
        created_at=project.created_at,
        updated_at=project.updated_at,
    )
