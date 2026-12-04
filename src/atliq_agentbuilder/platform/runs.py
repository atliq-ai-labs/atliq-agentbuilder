"""Run operations: create (with idempotency and ``wait``), cancel, resume."""

from __future__ import annotations

import asyncio
import contextlib
import time
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

import jsonschema

from atliq_agentbuilder.api.schemas import RunCreate
from atliq_agentbuilder.core.auth import Actor
from atliq_agentbuilder.core.errors import conflict, not_found, validation
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform.events import STREAM_END_STATUSES, TERMINAL_STATUSES, iso

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

IDEMPOTENCY_WINDOW = timedelta(hours=24)
MAX_IDEMPOTENCY_KEY = 128


def input_problems(schema: dict[str, Any] | None, value: Any) -> list[dict[str, str]]:
    """Problems of ``value`` against a JSON Schema, as ``[{path, message}]`` with paths under ``input``."""
    if not schema:
        return []
    validator = jsonschema.Draft202012Validator(schema)
    out: list[dict[str, str]] = []
    for err in sorted(validator.iter_errors(value), key=lambda e: list(e.path)):
        path = "input" + "".join(f"[{p}]" if isinstance(p, int) else f".{p}" for p in err.path)
        out.append({"path": path, "message": err.message})
    return out


async def create_run(
    ctx: AppContext, actor: Actor, agent_id: str, body: RunCreate, idempotency_key: str | None
) -> tuple[m.Run, bool]:
    """Queue a run. Returns ``(run, created)``: a repeated idempotency key returns the original run."""
    if idempotency_key is not None and not 0 < len(idempotency_key) <= MAX_IDEMPOTENCY_KEY:
        raise validation(
            "The Idempotency-Key must be 1 to 128 characters",
            [{"path": "Idempotency-Key", "message": "1 to 128 characters"}],
        )
    async with ctx.db.session() as s:
        agent = await repo.get_agent(s, agent_id)
        if agent is None:
            raise not_found("AGENT_NOT_FOUND", f"No agent '{agent_id}'")
        version = agent.live_version
        project_version: int | None = None
        if agent.source == "spec":
            row = await repo.get_agent_version(s, agent.id, version)
            schema = ((row.definition if row else {}).get("spec") or {}).get("input_schema")
            problems = input_problems(schema, body.input)
            if problems:
                raise validation("The input does not match the agent's input_schema", problems)
        else:
            project = await repo.get_project(s, agent.project_id or "")
            if project is None or project.live_version is None:
                raise conflict("PROJECT_NOT_READY", f"Project '{agent_id}' has no ready version")
            version = project_version = project.live_version
        if body.conversation_id is not None:
            conv = await s.get(m.Conversation, body.conversation_id)
            if conv is None:
                raise not_found("CONVERSATION_NOT_FOUND", f"No conversation '{body.conversation_id}'")
            if conv.agent_id != agent.id:
                raise conflict(
                    "CONVERSATION_MISMATCH", f"Conversation {conv.id} belongs to agent '{conv.agent_id}'"
                )
        if idempotency_key is not None:
            await repo.purge_idempotency(s, agent.id, idempotency_key, IDEMPOTENCY_WINDOW)
            existing = await repo.find_run_by_idempotency(s, agent.id, idempotency_key)
            if existing is not None:
                return existing, False
        principal = (
            body.principal.model_dump()
            if body.principal is not None
            else {"id": actor.name, "roles": [], "claims": {}}
        )
        fields: dict[str, Any] = {
            "agent_id": agent.id,
            "version": version,
            "input": body.input,
            "principal": principal,
            "metadata_": dict(body.metadata),
            "conversation_id": body.conversation_id,
            "source": agent.source,
            "project_version": project_version,
            "created_by": actor.name,
            "idempotency_key": idempotency_key,
        }
        if idempotency_key is not None:
            run = await repo.insert_run_idempotent(s, **fields)
            if run is None:  # lost a race with a request that carries the same key
                existing = await repo.find_run_by_idempotency(s, agent.id, idempotency_key)
                assert existing is not None
                return existing, False
        else:
            run = await repo.create_run(s, **fields)
        if (
            body.conversation_id is not None
            and isinstance(body.input, dict)
            and isinstance(body.input.get("message"), str)
        ):
            s.add(
                m.Message(
                    conversation_id=body.conversation_id,
                    role="user",
                    content=body.input["message"],
                    run_id=run.id,
                )
            )
        await repo.append_event(s, run.id, "run.status", {"status": "queued", "time": iso(datetime.now(UTC))})
        source = run.source
    ctx.hub.notify(run.id)
    (ctx.scheduler if source == "spec" else ctx.supervisor).wake()
    return run, True


async def wait_for_run(ctx: AppContext, run_id: str, seconds: float) -> m.Run:
    """Wait up to ``seconds`` for the run to finish or to need an approval, then return its current row."""
    deadline = time.monotonic() + seconds
    ev = ctx.hub.subscribe(run_id)
    try:
        while True:
            ev.clear()
            async with ctx.db.session() as s:
                run = await repo.get_run(s, run_id)
            assert run is not None
            remaining = deadline - time.monotonic()
            if run.status in STREAM_END_STATUSES or remaining <= 0:
                return run
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(ev.wait(), min(remaining, 0.5))
    finally:
        ctx.hub.unsubscribe(run_id, ev)


async def cancel_run(ctx: AppContext, run_id: str) -> m.Run:
    """Request cancellation. Queued and waiting runs are cancelled at once; a running run stops at its next
    opportunity (a spec run is interrupted, a project runner is asked to stop and then killed)."""
    now = datetime.now(UTC)
    running = False
    async with ctx.db.session() as s:
        run = await repo.get_run(s, run_id, for_update=True)
        if run is None:
            raise not_found("RUN_NOT_FOUND", f"No run '{run_id}'")
        if run.status in TERMINAL_STATUSES:
            raise conflict("RUN_FINISHED", f"Run {run_id} already {run.status}")
        run.cancel_requested = True
        if run.status in ("queued", "waiting_approval"):
            run.status = "cancelled"
            run.finished_at = now
            run.error = {"code": "CANCELLED", "message": "the run was cancelled", "details": None}
            for approval in await repo.approvals_of_run(s, run_id):
                if approval.status == "pending":
                    approval.status = "rejected"
                    approval.decided_at = now
                    approval.decision_comment = "the run was cancelled"
            await repo.append_event(s, run_id, "run.status", {"status": "cancelled", "time": iso(now)})
        else:
            running = True
        source = run.source
    ctx.hub.notify(run_id)
    if running:
        if source == "spec":
            task = ctx.running.get(run_id)
            if task is not None:
                task.cancel()
        else:
            ctx.supervisor.cancel(run_id)
        for _ in range(60):  # a short wait so that the answer usually shows the final status
            await asyncio.sleep(0.05)
            async with ctx.db.session() as s:
                current = await repo.get_run(s, run_id)
            if current is not None and current.status in TERMINAL_STATUSES:
                break
    async with ctx.db.session() as s:
        final = await repo.get_run(s, run_id)
    assert final is not None
    return final


async def resume_run(ctx: AppContext, run_id: str) -> m.Run:
    """Resume a failed project run from the last state its runner stored."""
    async with ctx.db.session() as s:
        run = await repo.get_run(s, run_id, for_update=True)
        if run is None:
            raise not_found("RUN_NOT_FOUND", f"No run '{run_id}'")
        if run.source != "project":
            raise conflict("NOT_RESUMABLE", "Only failed project runs can be resumed")
        if run.status != "failed":
            raise conflict("NOT_RESUMABLE", f"Run {run_id} is {run.status}: only a failed run can be resumed")
        if not run.state or "run_id" not in run.state:
            raise conflict("NOT_RESUMABLE", "The run stored no state to resume from")
        state = dict(run.state)
        state["status"] = "running"
        state["error"] = None
        state["error_code"] = None
        run.state = state
        run.status = "queued"
        run.error = None
        run.finished_at = None
        run.cancel_requested = False
        await repo.append_event(
            s, run_id, "run.status", {"status": "queued", "resumed": True, "time": iso(datetime.now(UTC))}
        )
    ctx.hub.notify(run_id)
    ctx.supervisor.wake()
    async with ctx.db.session() as s:
        fresh = await repo.get_run(s, run_id)
    assert fresh is not None
    return fresh
