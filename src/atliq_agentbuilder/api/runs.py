"""Runs: create, list, inspect, stream events, cancel and resume."""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Header, Query, Request, Response
from fastapi.responses import StreamingResponse

from atliq_agentbuilder.api import schemas as sc
from atliq_agentbuilder.api.deps import CtxDep, error_responses
from atliq_agentbuilder.api.views import run_view
from atliq_agentbuilder.core.auth import ActorDep
from atliq_agentbuilder.core.errors import not_found, validation
from atliq_agentbuilder.core.pagination import CursorParam, LimitParam, Page
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform import runs as runs_svc
from atliq_agentbuilder.platform.events import STREAM_END_STATUSES, event_dict, sse_frame

router = APIRouter(prefix="/v1", tags=["runs"])

HEARTBEAT_S = 15.0


async def _get_run(ctx: Any, run_id: str) -> m.Run:
    async with ctx.db.session() as s:
        run = await repo.get_run(s, run_id)
    if run is None:
        raise not_found("RUN_NOT_FOUND", f"No run '{run_id}'")
    return run


@router.post(
    "/agents/{agent_id}/runs",
    response_model=sc.RunRecord,
    status_code=202,
    summary="Start a run",
    responses={
        200: {
            "model": sc.RunRecord,
            "description": "The run finished (or is waiting for approval) within `wait`, or the `Idempotency-Key` was seen before.",
        },
        **error_responses(401, 404, 409, 422),
    },
)
async def create_run(
    agent_id: str,
    body: sc.RunCreate,
    response: Response,
    ctx: CtxDep,
    actor: ActorDep,
    idempotency_key: Annotated[
        str | None,
        Header(
            alias="Idempotency-Key",
            max_length=128,
            description="A repeated key for the same agent within 24 hours returns the original run.",
        ),
    ] = None,
) -> sc.RunRecord:
    """Queues a run and returns it (202). With `wait` (0 to 30 seconds) the response is held until the run finishes or
    needs an approval: 200 then carries the run. The principal defaults to the calling key's name."""
    run, created = await runs_svc.create_run(ctx, actor, agent_id, body, idempotency_key)
    if not created:
        response.status_code = 200
        return run_view(run)
    if body.wait > 0:
        run = await runs_svc.wait_for_run(ctx, run.id, body.wait)
        if run.status in STREAM_END_STATUSES:
            response.status_code = 200
    return run_view(run)


@router.get(
    "/runs", response_model=Page[sc.RunRecord], summary="List runs", responses=error_responses(401, 422)
)
async def list_runs(
    ctx: CtxDep,
    actor: ActorDep,
    agent_id: Annotated[str | None, Query(description="Only runs of this agent.")] = None,
    status: Annotated[str | None, Query(description="One status or several separated by commas.")] = None,
    created_after: Annotated[
        datetime | None, Query(description="ISO-8601 time; only runs created after it.")
    ] = None,
    q: Annotated[str | None, Query(max_length=64, description="Search by run id prefix.")] = None,
    limit: LimitParam = 50,
    cursor: CursorParam = None,
) -> Page[sc.RunRecord]:
    if status:
        bad = [
            x
            for x in status.split(",")
            if x not in ("queued", "running", "waiting_approval", "succeeded", "failed", "cancelled")
        ]
        if bad:
            raise validation(
                "Unknown status", [{"path": "status", "message": f"unknown status {', '.join(bad)}"}]
            )
    async with ctx.db.session() as s:
        rows, nxt = await repo.list_runs(
            s, limit, cursor, agent_id=agent_id, status=status, created_after=created_after, q=q
        )
    return Page[sc.RunRecord](data=[run_view(r) for r in rows], next_cursor=nxt)


@router.get(
    "/runs/{run_id}", response_model=sc.RunRecord, summary="Get a run", responses=error_responses(401, 404)
)
async def get_run(run_id: str, ctx: CtxDep, actor: ActorDep) -> sc.RunRecord:
    return run_view(await _get_run(ctx, run_id))


@router.get(
    "/runs/{run_id}/steps",
    response_model=Page[sc.RunStepRecord],
    summary="Steps of a run",
    responses=error_responses(401, 404),
)
async def list_steps(run_id: str, ctx: CtxDep, actor: ActorDep) -> Page[sc.RunStepRecord]:
    """Steps with rendered inputs and outputs, and their tool calls and model calls nested."""
    await _get_run(ctx, run_id)
    async with ctx.db.session() as s:
        steps = await repo.run_steps(s, run_id)
        tool_calls = await repo.tool_calls_of(s, run_id)
        llm_calls = await repo.llm_calls_of(s, run_id)
        approvals = await repo.approvals_of_run(s, run_id)
    calls_by_step: dict[str, list[sc.ToolCallRecord]] = {}
    for c in tool_calls:
        calls_by_step.setdefault(c.step_row_id, []).append(
            sc.ToolCallRecord.model_validate(c, from_attributes=True)
        )
    models_by_step: dict[str, list[sc.ModelCallRecord]] = {}
    for lc in llm_calls:
        models_by_step.setdefault(lc.step_row_id, []).append(
            sc.ModelCallRecord.model_validate(lc, from_attributes=True)
        )
    approval_by_step: dict[str, str] = {}
    for a in approvals:
        approval_by_step[a.step_id] = a.id
    out = []
    for st in steps:
        rec = sc.RunStepRecord(
            id=st.id,
            run_id=st.run_id,
            seq=st.seq,
            step_id=st.step_id,
            type=st.type,
            status=st.status,  # type: ignore[arg-type]
            attempt=st.attempt,
            rendered_input=st.rendered_input,
            output=st.output,
            error=st.error,
            tool_calls=calls_by_step.get(st.id, []),
            model_calls=models_by_step.get(st.id, []),
            approval_id=approval_by_step.get(st.step_id) if st.type == "approval" else None,
            started_at=st.started_at,
            finished_at=st.finished_at,
            duration_ms=st.duration_ms,
        )
        out.append(rec)
    return Page[sc.RunStepRecord](data=out)


async def _event_stream(ctx: Any, run_id: str, last_seq: int, request: Request) -> AsyncIterator[bytes]:
    ev = ctx.hub.subscribe(run_id)
    last_beat = time.monotonic()
    try:
        yield b"retry: 2000\n\n"
        while True:
            ev.clear()
            async with ctx.db.session() as s:
                rows = await repo.events_after(s, run_id, last_seq, 200)
                run = await repo.get_run(s, run_id)
            for row in rows:
                last_seq = row.seq
                yield sse_frame(event_dict(row))
            if rows:
                last_beat = time.monotonic()
                continue
            if run is None or run.status in STREAM_END_STATUSES:
                return  # the last stored event is the final run.status
            if await request.is_disconnected():
                return
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(ev.wait(), 1.0)
            if time.monotonic() - last_beat > HEARTBEAT_S:
                last_beat = time.monotonic()
                yield b": keep-alive\n\n"
    finally:
        ctx.hub.unsubscribe(run_id, ev)


@router.get(
    "/runs/{run_id}/events",
    summary="Stream the events of a run (server-sent events)",
    response_class=StreamingResponse,
    responses={
        200: {
            "description": (
                "`text/event-stream`. Each message has `id` (the event `seq`), `event` (its type) and `data`: a JSON object with "
                "`type`, `run_id`, `seq`, `time` and the event's own fields. Types: `run.status`, `step.started`, `step.finished`, "
                "`tool.called`, `tool.result`, `guardrail.checked`, `approval.requested`, `approval.decided`, `budget.warning`, "
                "`model.requested`. Past events are replayed first (send `Last-Event-ID` to skip the ones you have). The stream ends "
                "after the final `run.status` (`succeeded`, `failed`, `cancelled`, or `waiting_approval`: reconnect after the decision)."
            ),
            "content": {"text/event-stream": {"schema": {"type": "string"}}},
        },
        **error_responses(401, 404),
    },
)
async def run_events(
    run_id: str,
    request: Request,
    ctx: CtxDep,
    actor: ActorDep,
    last_event_id: Annotated[str | None, Header(alias="Last-Event-ID")] = None,
) -> StreamingResponse:
    await _get_run(ctx, run_id)
    try:
        last = int(last_event_id) if last_event_id else 0
    except ValueError:
        last = 0
    return StreamingResponse(
        _event_stream(ctx, run_id, last, request),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"},
    )


@router.get(
    "/runs/{run_id}/logs",
    response_model=sc.LogChunk,
    summary="Runner logs of a project run",
    responses=error_responses(401, 404),
)
async def run_logs(
    run_id: str,
    ctx: CtxDep,
    actor: ActorDep,
    tail: Annotated[int | None, Query(ge=1, le=100000, description="Only the last lines.")] = None,
) -> sc.LogChunk:
    """What the runner logged and wrote to stderr (project agents; empty for spec agents)."""
    run = await _get_run(ctx, run_id)
    return sc.LogChunk(lines=ctx.storage.read_log(run_id, tail), status=run.status)  # type: ignore[arg-type]


@router.post(
    "/runs/{run_id}/cancel",
    response_model=sc.RunRecord,
    summary="Cancel a run",
    responses=error_responses(401, 404, 409),
)
async def cancel_run(run_id: str, ctx: CtxDep, actor: ActorDep) -> sc.RunRecord:
    """Queued and waiting runs are cancelled at once; a running run stops as soon as it can."""
    return run_view(await runs_svc.cancel_run(ctx, run_id))


@router.post(
    "/runs/{run_id}/resume",
    response_model=sc.RunRecord,
    summary="Resume a failed project run",
    responses=error_responses(401, 404, 409),
)
async def resume_run(run_id: str, ctx: CtxDep, actor: ActorDep) -> sc.RunRecord:
    """Starts a new runner from the last state the failed run stored."""
    return run_view(await runs_svc.resume_run(ctx, run_id))
