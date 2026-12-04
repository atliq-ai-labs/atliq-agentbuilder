"""How a run segment ends: finished, failed, cancelled or waiting for approval.

Spec runs (the engine adapter) and project runs (the supervisor) both end here, so a run row, its events and its
approvals look the same for both.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from atliq.agents.state import RunState
from sqlalchemy.ext.asyncio import AsyncSession

from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform import approvals as approvals_mod
from atliq_agentbuilder.platform.checkpointer import counters_of
from atliq_agentbuilder.platform.events import iso

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

log = logging.getLogger("atliq.outcomes")

TERMINAL = ("succeeded", "failed", "cancelled")


def state_json(state: RunState | dict[str, Any] | None) -> dict[str, Any] | None:
    if state is None:
        return None
    return state.model_dump(mode="json") if isinstance(state, RunState) else state


def usage_of(state: dict[str, Any] | None) -> dict[str, int]:
    u = (state or {}).get("usage") or {}
    return {
        "input_tokens": int(u.get("input_tokens", 0)),
        "output_tokens": int(u.get("output_tokens", 0)),
        "model_calls": int(u.get("model_calls", 0)),
        "tool_calls": int(u.get("tool_calls", 0)),
    }


def _apply_counters(row: m.Run, state: dict[str, Any] | None) -> None:
    if state is None:
        return
    row.state = state
    for key, value in counters_of(state).items():
        setattr(row, key, value)


def _finished_metrics(ctx: AppContext, row: m.Run) -> None:
    started = row.started_at or row.created_at
    finished = row.finished_at or datetime.now(UTC)
    ctx.metrics.run_finished(
        row.status,
        row.agent_id,
        duration_s=row.active_ms / 1000 if row.active_ms else max((finished - started).total_seconds(), 0.0),
        cost=float(row.cost),
        model_calls=row.llm_calls,
        tool_calls=row.tool_calls,
    )


async def succeeded(
    ctx: AppContext,
    run_id: str,
    output: Any,
    state: dict[str, Any] | None,
    *,
    note: str | None = None,
    usage: dict[str, Any] | None = None,
    cost: float | None = None,
    guardrails: list[dict[str, Any]] | None = None,
) -> None:
    now = datetime.now(UTC)
    async with ctx.db.session() as s:
        row = await repo.get_run(s, run_id, for_update=True)
        if row is None or row.status == "cancelled":
            return
        row.status = "succeeded"
        row.output = output
        row.error = None
        row.finished_at = now
        _apply_counters(row, state)
        if usage is not None:
            row.prompt_tokens = int(usage.get("input_tokens", 0))
            row.completion_tokens = int(usage.get("output_tokens", 0))
            row.llm_calls = int(usage.get("model_calls", 0))
            row.tool_calls = int(usage.get("tool_calls", 0))
        if cost is not None:
            row.cost = round(float(cost), 6)  # type: ignore[assignment]
        if guardrails is not None:
            row.guardrail_results = guardrails
        data = {
            "status": "succeeded",
            "output": output,
            "usage": {
                "input_tokens": row.prompt_tokens,
                "output_tokens": row.completion_tokens,
                "model_calls": row.llm_calls,
                "tool_calls": row.tool_calls,
            },
            "cost": float(row.cost),
            **({"note": note} if note else {}),
            "time": iso(now),
        }
        await repo.append_event(s, run_id, "run.status", data)
        await _conversation_reply(s, row, output)
        _finished_metrics(ctx, row)
    ctx.hub.notify(run_id)


async def failed(
    ctx: AppContext, run_id: str, error: dict[str, Any], state: dict[str, Any] | None = None
) -> None:
    now = datetime.now(UTC)
    async with ctx.db.session() as s:
        row = await repo.get_run(s, run_id, for_update=True)
        if row is None or row.status == "cancelled":
            return
        row.status = "failed"
        row.error = error
        row.finished_at = now
        _apply_counters(row, state)
        await repo.append_event(
            s,
            run_id,
            "run.status",
            {"status": "failed", "error": error, "usage": usage_of(state), "time": iso(now)},
        )
        _finished_metrics(ctx, row)
    ctx.hub.notify(run_id)


async def cancelled(ctx: AppContext, run_id: str) -> None:
    now = datetime.now(UTC)
    async with ctx.db.session() as s:
        row = await repo.get_run(s, run_id, for_update=True)
        if row is None or row.status in TERMINAL:
            return
        row.status = "cancelled"
        row.finished_at = now
        row.error = {"code": "CANCELLED", "message": "the run was cancelled", "details": None}
        await _reject_pending(s, row.id, "the run was cancelled")
        await repo.append_event(s, run_id, "run.status", {"status": "cancelled", "time": iso(now)})
        _finished_metrics(ctx, row)
    ctx.hub.notify(run_id)


async def waiting(
    ctx: AppContext, run_id: str, state: dict[str, Any], requests: list[dict[str, Any]]
) -> None:
    """The engine (or a runner) paused for approvals: store the state and create the approval rows."""
    async with ctx.db.session() as s:
        row = await repo.get_run(s, run_id, for_update=True)
        if row is None:
            return
        created = await approvals_mod.sync_rows(s, row, requests, state)
        row.status = "waiting_approval"
        _apply_counters(row, state)
        await repo.append_event(
            s,
            run_id,
            "run.status",
            {
                "status": "waiting_approval",
                "approvals": [a.id for a in created],
                "time": iso(datetime.now(UTC)),
            },
        )
        agent_id = row.agent_id
    ctx.hub.notify(run_id)
    approvals_mod.fire_webhooks(ctx, created, agent_id)


async def _reject_pending(s: AsyncSession, run_id: str, comment: str) -> None:
    now = datetime.now(UTC)
    for approval in await repo.approvals_of_run(s, run_id):
        if approval.status == "pending":
            approval.status = "rejected"
            approval.decided_at = now
            approval.decision_comment = comment


async def _conversation_reply(s: AsyncSession, row: m.Run, output: Any) -> None:
    """On success the assistant text (``output.text`` or ``output.message``) joins the conversation."""
    if not row.conversation_id or not isinstance(output, dict):
        return
    text = output.get("text") if isinstance(output.get("text"), str) else output.get("message")
    if isinstance(text, str) and text:
        s.add(m.Message(conversation_id=row.conversation_id, role="assistant", content=text, run_id=row.id))


def cancel_queued_or_waiting_values(now: datetime) -> dict[str, Any]:
    return {
        "status": "cancelled",
        "finished_at": now,
        "error": {"code": "CANCELLED", "message": "the run was cancelled", "details": None},
    }
