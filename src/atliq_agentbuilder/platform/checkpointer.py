"""The run checkpointer: the SDK ``RunState`` is written to ``runs.state`` after each model turn, tool call and step."""

from __future__ import annotations

from typing import Any

from atliq.agents.state import RunState
from sqlalchemy import update

from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db.session import Database


def counters_of(state: RunState | dict[str, Any]) -> dict[str, Any]:
    """The ``runs`` columns derived from a state: usage, cost, step position and guardrail results."""
    data = state.model_dump(mode="json") if isinstance(state, RunState) else state
    usage = data.get("usage") or {}
    workflow = data.get("workflow") or {}
    budget = data.get("budget") or {}
    cost = data.get("cost")
    if cost is None:
        cost = budget.get("cost") or 0.0
    return {
        "prompt_tokens": int(usage.get("input_tokens", 0)),
        "completion_tokens": int(usage.get("output_tokens", 0)),
        "llm_calls": int(usage.get("model_calls", 0)),
        "tool_calls": int(usage.get("tool_calls", 0)),
        "cost": round(float(cost), 6),
        "active_ms": int(float(budget.get("active_seconds", 0.0)) * 1000),
        "current_step": workflow.get("current_step"),
        "step_count": int(workflow.get("steps_run", 0)),
        "guardrail_results": data.get("guardrails") or [],
        "trace_id": data.get("trace_id"),
    }


class RunCheckpointer:
    """Implements the SDK ``Checkpointer`` protocol over one run row. Each save is one transaction."""

    def __init__(self, db: Database, run_id: str) -> None:
        self._db = db
        self._run_id = run_id
        #: The latest state handed to ``save`` (the engine mutates one object for the whole run).
        self.last_state: RunState | None = None
        self.saves = 0

    async def save(self, state: RunState) -> None:
        self.last_state = state
        payload = state.model_dump(mode="json")
        values = {"state": payload, **counters_of(payload)}
        async with self._db.session() as s:
            await s.execute(update(m.Run).where(m.Run.id == state.run_id).values(**values))
        self.saves += 1

    async def load(self, run_id: str) -> RunState | None:
        async with self._db.session() as s:
            run = await s.get(m.Run, run_id)
        if run is None or not run.state or "run_id" not in run.state:
            return None
        return RunState.model_validate(run.state)


async def store_state(db: Database, run_id: str, state: dict[str, Any]) -> None:
    """Store a state received from a project runner (a ``RunState`` as JSON) and its counters."""
    async with db.session() as s:
        await s.execute(update(m.Run).where(m.Run.id == run_id).values(state=state, **counters_of(state)))
