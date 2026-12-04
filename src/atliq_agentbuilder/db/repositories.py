"""Data access. Every function takes an open ``AsyncSession``; transactions belong to the caller."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import and_, delete, func, or_, select, text, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from atliq_agentbuilder.core.ids import new_id
from atliq_agentbuilder.core.pagination import decode_cursor, encode_cursor
from atliq_agentbuilder.db import models as m


def utcnow() -> datetime:
    return datetime.now(UTC)


# ------------------------------------------------------------------------------------------ agents


async def get_agent(s: AsyncSession, agent_id: str, *, include_deleted: bool = False) -> m.Agent | None:
    agent = await s.get(m.Agent, agent_id)
    if agent is None or (agent.deleted_at is not None and not include_deleted):
        return None
    return agent


async def get_agent_version(s: AsyncSession, agent_id: str, version: int) -> m.AgentVersion | None:
    return await s.get(m.AgentVersion, (agent_id, version))


async def create_agent(
    s: AsyncSession,
    *,
    agent_id: str,
    name: str,
    description: str | None,
    definition: dict[str, Any] | None,
    created_by: str | None,
    source: str = "spec",
    project_id: str | None = None,
    live_version: int = 1,
    note: str | None = None,
) -> m.Agent:
    existing = await get_agent(s, agent_id, include_deleted=True)
    now = utcnow()
    if existing is not None:
        # a deleted agent with the same id is revived: its versions and run history stay
        existing.deleted_at = None
        existing.name = name
        existing.description = description
        existing.source = source
        existing.project_id = project_id
        existing.updated_at = now
        if definition is not None:
            await _add_version(s, existing, definition, note, created_by)
        else:
            existing.live_version = live_version
        return existing
    agent = m.Agent(
        id=agent_id,
        name=name,
        description=description,
        live_version=live_version,
        source=source,
        project_id=project_id,
        created_at=now,
        updated_at=now,
    )
    s.add(agent)
    await s.flush()
    if definition is not None:
        s.add(
            m.AgentVersion(
                agent_id=agent_id,
                version=1,
                definition=definition,
                note=note,
                created_by=created_by,
                created_at=now,
            )
        )
    await s.flush()
    return agent


async def _add_version(
    s: AsyncSession, agent: m.Agent, definition: dict[str, Any], note: str | None, created_by: str | None
) -> m.AgentVersion:
    latest = (
        await s.execute(select(func.max(m.AgentVersion.version)).where(m.AgentVersion.agent_id == agent.id))
    ).scalar() or 0
    now = utcnow()
    row = m.AgentVersion(
        agent_id=agent.id,
        version=latest + 1,
        definition=definition,
        note=note,
        created_by=created_by,
        created_at=now,
    )
    s.add(row)
    agent.live_version = latest + 1
    agent.updated_at = now
    meta = definition.get("metadata", {})
    agent.name = meta.get("name", agent.name)
    agent.description = meta.get("description", agent.description)
    await s.flush()
    return row


async def add_agent_version(
    s: AsyncSession, agent: m.Agent, definition: dict[str, Any], note: str | None, created_by: str | None
) -> m.AgentVersion:
    return await _add_version(s, agent, definition, note, created_by)


async def list_agent_versions(s: AsyncSession, agent_id: str) -> list[m.AgentVersion]:
    rows = await s.execute(
        select(m.AgentVersion)
        .where(m.AgentVersion.agent_id == agent_id)
        .order_by(m.AgentVersion.version.desc())
    )
    return list(rows.scalars())


async def list_agents(
    s: AsyncSession, limit: int, cursor: str | None
) -> tuple[list[tuple[m.Agent, m.Run | None]], str | None]:
    """Agents ordered by name with their latest run."""
    c = decode_cursor(cursor, text=("n", "i"))
    last_run = (
        select(m.Run.id, m.Run.agent_id, m.Run.status, m.Run.created_at)
        .distinct(m.Run.agent_id)
        .order_by(m.Run.agent_id, m.Run.created_at.desc(), m.Run.id.desc())
        .subquery()
    )
    q = (
        select(m.Agent, last_run.c.id, last_run.c.status, last_run.c.created_at)
        .outerjoin(last_run, last_run.c.agent_id == m.Agent.id)
        .where(m.Agent.deleted_at.is_(None))
        .order_by(func.lower(m.Agent.name), m.Agent.id)
    )
    if c is not None:
        q = q.where(
            or_(
                func.lower(m.Agent.name) > c["n"],
                and_(func.lower(m.Agent.name) == c["n"], m.Agent.id > c["i"]),
            )
        )
    rows = (await s.execute(q.limit(limit + 1))).all()
    page = rows[:limit]
    nxt = None
    if len(rows) > limit:
        last = page[-1][0]
        nxt = encode_cursor({"n": last.name.lower(), "i": last.id})
    out: list[tuple[m.Agent, m.Run | None]] = []
    for agent, rid, status, created in page:
        run = None
        if rid is not None:
            run = m.Run(id=rid, status=status, created_at=created, agent_id=agent.id)
        out.append((agent, run))
    return out, nxt


async def last_run_of(s: AsyncSession, agent_id: str) -> m.Run | None:
    row = await s.execute(
        select(m.Run)
        .where(m.Run.agent_id == agent_id)
        .order_by(m.Run.created_at.desc(), m.Run.id.desc())
        .limit(1)
    )
    return row.scalar_one_or_none()


# ------------------------------------------------------------------------------------------ runs


async def create_run(s: AsyncSession, **fields: Any) -> m.Run:
    run = m.Run(id=new_id("run"), status="queued", created_at=utcnow(), **fields)
    s.add(run)
    await s.flush()
    return run


async def find_run_by_idempotency(s: AsyncSession, agent_id: str, key: str) -> m.Run | None:
    row = await s.execute(select(m.Run).where(m.Run.agent_id == agent_id, m.Run.idempotency_key == key))
    return row.scalar_one_or_none()


async def insert_run_idempotent(s: AsyncSession, **fields: Any) -> m.Run | None:
    """Insert a run; returns ``None`` when ``(agent_id, idempotency_key)`` already exists."""
    run_id = new_id("run")
    values = {"id": run_id, "status": "queued", "created_at": utcnow(), **fields}
    if "metadata_" in values:
        values["metadata"] = values.pop("metadata_")
    stmt = (
        pg_insert(m.Run)
        .values(**values)
        .on_conflict_do_nothing(
            index_elements=[m.Run.agent_id, m.Run.idempotency_key],
            index_where=text("idempotency_key IS NOT NULL"),
        )
        .returning(m.Run.id)
    )
    got = (await s.execute(stmt)).scalar_one_or_none()
    if got is None:
        return None
    return await s.get(m.Run, run_id)


async def get_run(s: AsyncSession, run_id: str, *, for_update: bool = False) -> m.Run | None:
    q = select(m.Run).where(m.Run.id == run_id)
    if for_update:
        q = q.with_for_update()
    return (await s.execute(q)).scalar_one_or_none()


async def list_runs(
    s: AsyncSession,
    limit: int,
    cursor: str | None,
    *,
    agent_id: str | None = None,
    status: str | None = None,
    created_after: datetime | None = None,
    q: str | None = None,
) -> tuple[list[m.Run], str | None]:
    query = select(m.Run).order_by(m.Run.created_at.desc(), m.Run.id.desc())
    if agent_id:
        query = query.where(m.Run.agent_id == agent_id)
    if status:
        statuses = [x for x in status.split(",") if x]
        query = query.where(m.Run.status.in_(statuses))
    if created_after:
        query = query.where(m.Run.created_at > created_after)
    if q:
        query = query.where(m.Run.id.ilike(q.replace("%", "").replace("_", "\\_") + "%", escape="\\"))
    c = decode_cursor(cursor, text=("i",), times=("t",))
    if c is not None:
        at = c["t"]
        query = query.where(or_(m.Run.created_at < at, and_(m.Run.created_at == at, m.Run.id < c["i"])))
    rows = list((await s.execute(query.limit(limit + 1))).scalars())
    nxt = None
    if len(rows) > limit:
        rows = rows[:limit]
        nxt = encode_cursor({"t": rows[-1].created_at.isoformat(), "i": rows[-1].id})
    return rows, nxt


async def claim_run(s: AsyncSession, source: str) -> m.Run | None:
    """Claim the oldest queued run of ``source`` (``FOR UPDATE SKIP LOCKED``) and mark it running."""
    row = (
        await s.execute(
            text(
                "UPDATE runs SET status = 'running', started_at = COALESCE(started_at, now()) "
                "WHERE id = (SELECT id FROM runs WHERE status = 'queued' AND source = :source "
                "ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id"
            ),
            {"source": source},
        )
    ).scalar_one_or_none()
    if row is None:
        return None
    run = await get_run(s, row)
    if run is not None:
        await s.refresh(run)
    return run


async def requeue_running(s: AsyncSession) -> list[str]:
    """Start-up recovery: every run that was ``running`` goes back to the queue."""
    rows = await s.execute(
        update(m.Run).where(m.Run.status == "running").values(status="queued").returning(m.Run.id)
    )
    return [r for (r,) in rows.all()]


async def append_event(s: AsyncSession, run_id: str, type_: str, data: dict[str, Any]) -> int:
    """Append an event with the next ``seq`` of the run and return it."""
    for _ in range(5):
        row = (
            await s.execute(
                text(
                    "INSERT INTO run_events (run_id, seq, type, data) "
                    "VALUES (:run_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_events WHERE run_id = :run_id), :type, CAST(:data AS jsonb)) "
                    "ON CONFLICT (run_id, seq) DO NOTHING RETURNING seq"
                ),
                {"run_id": run_id, "type": type_, "data": _json(data)},
            )
        ).scalar_one_or_none()
        if row is not None:
            return int(row)
    raise RuntimeError("could not allocate an event sequence number")


def _json(value: Any) -> str:
    from atliq_agentbuilder.db.session import _dumps

    return _dumps(value)


async def events_after(s: AsyncSession, run_id: str, after_seq: int, limit: int = 500) -> list[m.RunEvent]:
    rows = await s.execute(
        select(m.RunEvent)
        .where(m.RunEvent.run_id == run_id, m.RunEvent.seq > after_seq)
        .order_by(m.RunEvent.seq)
        .limit(limit)
    )
    return list(rows.scalars())


# ------------------------------------------------------------------------------------------ steps


async def run_steps(s: AsyncSession, run_id: str) -> list[m.RunStep]:
    rows = await s.execute(select(m.RunStep).where(m.RunStep.run_id == run_id).order_by(m.RunStep.seq))
    return list(rows.scalars())


async def tool_calls_of(s: AsyncSession, run_id: str) -> list[m.ToolCall]:
    rows = await s.execute(
        select(m.ToolCall).where(m.ToolCall.run_id == run_id).order_by(m.ToolCall.created_at, m.ToolCall.id)
    )
    return list(rows.scalars())


async def llm_calls_of(s: AsyncSession, run_id: str) -> list[m.LlmCall]:
    rows = await s.execute(select(m.LlmCall).where(m.LlmCall.run_id == run_id).order_by(m.LlmCall.id))
    return list(rows.scalars())


# ------------------------------------------------------------------------------------------ approvals


async def get_approval(s: AsyncSession, approval_id: str, *, for_update: bool = False) -> m.Approval | None:
    q = select(m.Approval).where(m.Approval.id == approval_id)
    if for_update:
        q = q.with_for_update()
    return (await s.execute(q)).scalar_one_or_none()


async def list_approvals(
    s: AsyncSession,
    limit: int,
    cursor: str | None,
    *,
    status: str | None = None,
    agent_id: str | None = None,
    run_id: str | None = None,
) -> tuple[list[tuple[m.Approval, m.Run]], str | None]:
    pending_first = status is None
    _ = pending_first
    q = (
        select(m.Approval, m.Run)
        .join(m.Run, m.Run.id == m.Approval.run_id)
        .order_by(m.Approval.created_at.desc(), m.Approval.id.desc())
    )
    if status:
        q = q.where(m.Approval.status.in_([x for x in status.split(",") if x]))
    if agent_id:
        q = q.where(m.Run.agent_id == agent_id)
    if run_id:
        q = q.where(m.Approval.run_id == run_id)
    c = decode_cursor(cursor, text=("i",), times=("t",))
    if c is not None:
        at = c["t"]
        q = q.where(
            or_(m.Approval.created_at < at, and_(m.Approval.created_at == at, m.Approval.id < c["i"]))
        )
    rows = (await s.execute(q.limit(limit + 1))).all()
    nxt = None
    if len(rows) > limit:
        rows = rows[:limit]
        nxt = encode_cursor({"t": rows[-1][0].created_at.isoformat(), "i": rows[-1][0].id})
    return [(a, r) for a, r in rows], nxt


async def approvals_of_run(s: AsyncSession, run_id: str) -> list[m.Approval]:
    rows = await s.execute(
        select(m.Approval).where(m.Approval.run_id == run_id).order_by(m.Approval.created_at, m.Approval.id)
    )
    return list(rows.scalars())


async def due_approvals(s: AsyncSession, now: datetime) -> list[m.Approval]:
    rows = await s.execute(
        select(m.Approval)
        .where(
            m.Approval.status == "pending", m.Approval.expires_at.is_not(None), m.Approval.expires_at <= now
        )
        .with_for_update(skip_locked=True)
    )
    return list(rows.scalars())


# ------------------------------------------------------------------------------------------ tools and secrets


async def get_tool(s: AsyncSession, name: str) -> m.Tool | None:
    return (await s.execute(select(m.Tool).where(m.Tool.name == name))).scalar_one_or_none()


async def all_tools(s: AsyncSession) -> list[m.Tool]:
    return list((await s.execute(select(m.Tool).order_by(m.Tool.name))).scalars())


async def list_tools(s: AsyncSession, limit: int, cursor: str | None) -> tuple[list[m.Tool], str | None]:
    c = decode_cursor(cursor, text=("n",))
    q = select(m.Tool).order_by(m.Tool.name)
    if c is not None:
        q = q.where(m.Tool.name > c["n"])
    rows = list((await s.execute(q.limit(limit + 1))).scalars())
    nxt = None
    if len(rows) > limit:
        rows = rows[:limit]
        nxt = encode_cursor({"n": rows[-1].name})
    return rows, nxt


async def get_secret_rows(s: AsyncSession, names: list[str] | None = None) -> list[m.Secret]:
    q = select(m.Secret).order_by(m.Secret.name)
    if names is not None:
        q = q.where(m.Secret.name.in_(names))
    return list((await s.execute(q)).scalars())


# ------------------------------------------------------------------------------------------ conversations


async def conversation_messages(
    s: AsyncSession, conversation_id: str, limit: int | None = None, *, exclude_run: str | None = None
) -> list[m.Message]:
    q = select(m.Message).where(m.Message.conversation_id == conversation_id)
    if exclude_run:
        q = q.where(or_(m.Message.run_id.is_(None), m.Message.run_id != exclude_run))
    q = q.order_by(m.Message.id.desc())
    if limit:
        q = q.limit(limit)
    rows = list((await s.execute(q)).scalars())
    rows.reverse()
    return rows


# ------------------------------------------------------------------------------------------ projects


async def get_project(s: AsyncSession, project_id: str) -> m.Project | None:
    p = await s.get(m.Project, project_id)
    return p if p is not None and p.deleted_at is None else None


async def get_project_by_name(
    s: AsyncSession, name: str, *, include_deleted: bool = False
) -> m.Project | None:
    p = (await s.execute(select(m.Project).where(m.Project.name == name))).scalar_one_or_none()
    if p is not None and p.deleted_at is not None and not include_deleted:
        return None
    return p


async def project_versions(s: AsyncSession, project_id: str) -> list[m.ProjectVersion]:
    rows = await s.execute(
        select(m.ProjectVersion)
        .where(m.ProjectVersion.project_id == project_id)
        .order_by(m.ProjectVersion.version.desc())
    )
    return list(rows.scalars())


async def list_projects(
    s: AsyncSession, limit: int, cursor: str | None
) -> tuple[list[m.Project], str | None]:
    c = decode_cursor(cursor, text=("n",))
    q = select(m.Project).where(m.Project.deleted_at.is_(None)).order_by(m.Project.name)
    if c is not None:
        q = q.where(m.Project.name > c["n"])
    rows = list((await s.execute(q.limit(limit + 1))).scalars())
    nxt = None
    if len(rows) > limit:
        rows = rows[:limit]
        nxt = encode_cursor({"n": rows[-1].name})
    return rows, nxt


async def recent_run_inputs(s: AsyncSession, agent_id: str, limit: int = 20) -> list[Any]:
    rows = await s.execute(
        select(m.Run.input)
        .where(m.Run.agent_id == agent_id, m.Run.status == "succeeded")
        .order_by(m.Run.created_at.desc())
        .limit(limit)
    )
    return [r for (r,) in rows.all()]


async def purge_idempotency(s: AsyncSession, agent_id: str, key: str, older_than: timedelta) -> None:
    """A key older than the idempotency window can be used again: free it on the old run."""
    await s.execute(
        update(m.Run)
        .where(
            m.Run.agent_id == agent_id, m.Run.idempotency_key == key, m.Run.created_at < utcnow() - older_than
        )
        .values(idempotency_key=None)
    )


_ = delete


async def revoke_session(s: AsyncSession, sid: str, expires_at: datetime) -> None:
    """Refuse the console session ``sid`` until ``expires_at``; expired entries are dropped on the way."""
    await s.execute(delete(m.RevokedSession).where(m.RevokedSession.expires_at < utcnow()))
    await s.execute(
        pg_insert(m.RevokedSession)
        .values(sid=sid, expires_at=expires_at)
        .on_conflict_do_nothing(index_elements=[m.RevokedSession.sid])
    )


async def session_revoked(s: AsyncSession, sid: str) -> bool:
    return (await s.get(m.RevokedSession, sid)) is not None
