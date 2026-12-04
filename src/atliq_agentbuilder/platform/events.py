"""Run events: the SDK's events under their platform names, stored in ``run_events`` and streamed over SSE."""

from __future__ import annotations

import asyncio
import json
from collections import defaultdict
from datetime import UTC, datetime
from typing import Any

from atliq.agents.events import Event

from atliq_agentbuilder.db import models as m

#: SDK event type to platform event type. ``run_started`` and ``run_finished`` are replaced by ``run.status``;
#: ``text_delta`` is not stored (a streamed model answer is recorded whole in the model call).
SDK_TO_PLATFORM = {
    "step_started": "step.started",
    "step_finished": "step.finished",
    "tool_called": "tool.called",
    "tool_result": "tool.result",
    "guardrail_checked": "guardrail.checked",
    "approval_requested": "approval.requested",
    "approval_decided": "approval.decided",
    "budget_warning": "budget.warning",
    "model_requested": "model.requested",
}

#: The statuses after which the event stream of a run ends (a run waiting for approval is released by
#: the engine; reconnect with ``Last-Event-ID`` after the decision to follow the rest).
STREAM_END_STATUSES = frozenset({"waiting_approval", "succeeded", "failed", "cancelled"})
TERMINAL_STATUSES = frozenset({"succeeded", "failed", "cancelled"})


def iso(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def now_iso() -> str:
    return iso(datetime.now(UTC))


def to_platform_event(event: Event) -> tuple[str, dict[str, Any]] | None:
    """The platform type and data of an SDK event, or ``None`` for events that are not stored."""
    platform_type = SDK_TO_PLATFORM.get(event.type)  # type: ignore[attr-defined]
    if platform_type is None:
        return None
    data = json.loads(event.model_dump_json(exclude={"run_id", "seq", "type"}))
    data["time"] = iso(event.time)
    return platform_type, data


def event_dict(row: m.RunEvent) -> dict[str, Any]:
    """``{type, run_id, seq, time, ...data}``: the JSON of one event."""
    data = dict(row.data)
    time = data.pop("time", None) or iso(row.created_at)
    return {"type": row.type, "run_id": row.run_id, "seq": row.seq, "time": time, **data}


def sse_frame(event: dict[str, Any]) -> bytes:
    body = json.dumps(event, separators=(",", ":"), default=str)
    return f"id: {event['seq']}\nevent: {event['type']}\ndata: {body}\n\n".encode()


class EventHub:
    """Wakes the SSE streams of a run when a new event was stored (single process)."""

    def __init__(self) -> None:
        self._waiters: dict[str, set[asyncio.Event]] = defaultdict(set)

    def subscribe(self, run_id: str) -> asyncio.Event:
        ev = asyncio.Event()
        self._waiters[run_id].add(ev)
        return ev

    def unsubscribe(self, run_id: str, ev: asyncio.Event) -> None:
        waiters = self._waiters.get(run_id)
        if waiters is not None:
            waiters.discard(ev)
            if not waiters:
                self._waiters.pop(run_id, None)

    def notify(self, run_id: str) -> None:
        for ev in list(self._waiters.get(run_id, ())):
            ev.set()

    def subscribers(self, run_id: str) -> int:
        return len(self._waiters.get(run_id, ()))
