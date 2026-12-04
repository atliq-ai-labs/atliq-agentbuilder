"""Turns the SDK's events and model calls of a run into ``run_events``, ``run_steps``, ``llm_calls`` and ``tool_calls``."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from atliq.agents.events import (
    ApprovalRequested,
    Event,
    GuardrailChecked,
    ModelRequested,
    StepFinished,
    StepStarted,
    ToolCalled,
    ToolResult,
)
from atliq.agents.idempotency import derive_idempotency_key
from atliq.agents.models.base import Message, Model, ModelDelta, ModelResponse, ModelSettings, ToolSpec
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from atliq_agentbuilder.core.ids import new_id
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform.events import iso, to_platform_event

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

log = logging.getLogger("atliq.recorder")


def _parse(content: str) -> Any:
    try:
        return json.loads(content)
    except (ValueError, TypeError):
        return content


class RunRecorder:
    """The event handler of one run (or resume). Handles events one at a time and never fails the run."""

    def __init__(
        self,
        ctx: AppContext,
        run: m.Run,
        *,
        tool_types: dict[str, str] | None = None,
        step_defs: dict[str, dict[str, Any]] | None = None,
    ) -> None:
        self.ctx = ctx
        self.run_id = run.id
        self.tool_types = tool_types or {}
        self.step_defs = step_defs or {}
        self.store_content = ctx.settings.store_content
        self._lock = asyncio.Lock()
        self._step: tuple[str, str, str, datetime] | None = None  # row id, step id, type, started
        self._pending_models: list[dict[str, Any]] = []
        self._tool_rows: dict[str, tuple[str, float]] = {}
        self._iteration = 0
        self.events = 0

    # -- events --------------------------------------------------------------------------------------

    async def handle(self, event: Event) -> None:
        try:
            async with self._lock:
                await self._handle(event)
        except Exception:  # an event that cannot be stored must not fail the run
            log.exception("could not record event %s of run %s", getattr(event, "type", "?"), self.run_id)

    async def _handle(self, event: Event) -> None:
        mapped = to_platform_event(event)
        async with self.ctx.db.session() as s:
            if isinstance(event, StepStarted):
                await self._step_started(s, event)
            elif isinstance(event, StepFinished):
                await self._step_finished(s, event)
            elif isinstance(event, ToolCalled):
                extra = await self._tool_called(s, event)
                if mapped is not None:
                    mapped[1].update(extra)
            elif isinstance(event, ToolResult):
                await self._tool_result(s, event)
            elif isinstance(event, ModelRequested):
                self._iteration = event.iteration
            elif isinstance(event, ApprovalRequested):
                await self._approval_requested(s, event)
            elif isinstance(event, GuardrailChecked):
                self.ctx.metrics.guardrail(event.guardrail, event.action)
            if mapped is not None:
                await repo.append_event(s, self.run_id, mapped[0], mapped[1])
                self.events += 1
        if mapped is not None:
            self.ctx.hub.notify(self.run_id)

    async def _step_started(self, s: AsyncSession, e: StepStarted) -> None:
        count = (
            await s.execute(
                select(func.count())
                .select_from(m.RunStep)
                .where(m.RunStep.run_id == self.run_id, m.RunStep.step_id == e.step_id)
            )
        ).scalar() or 0
        row_id = new_id("stp")
        rendered = None
        definition = self.step_defs.get(e.step_id) or {}
        if e.step_type == "branch":
            rendered = {"cases": definition.get("cases", []), "default": definition.get("default")}
        await s.execute(
            text(
                "INSERT INTO run_steps (id, run_id, seq, step_id, type, status, attempt, rendered_input, started_at) "
                "VALUES (:id, :run_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_steps WHERE run_id = :run_id), :step_id, :type, 'running', :attempt, CAST(:rendered AS jsonb), :started)"
            ),
            {
                "id": row_id,
                "run_id": self.run_id,
                "step_id": e.step_id,
                "type": e.step_type,
                "attempt": int(count) + 1,
                "rendered": json.dumps(rendered) if rendered is not None else None,
                "started": e.time,
            },
        )
        self._step = (row_id, e.step_id, e.step_type, e.time)
        self._iteration = 0
        for call in self._pending_models:  # model calls made before the first step (guardrails)
            await self._insert_model_call(s, row_id, call)
        self._pending_models.clear()

    async def _open_step(self, s: AsyncSession, step_id: str) -> m.RunStep | None:
        row = await s.execute(
            select(m.RunStep)
            .where(
                m.RunStep.run_id == self.run_id,
                m.RunStep.step_id == step_id,
                m.RunStep.status.in_(("running", "waiting")),
            )
            .order_by(m.RunStep.seq.desc())
            .limit(1)
        )
        return row.scalar_one_or_none()

    async def _step_finished(self, s: AsyncSession, e: StepFinished) -> None:
        row = await self._open_step(s, e.step_id)
        if row is None:  # resumed in a process that never saw the start
            await self._step_started(
                s,
                StepStarted(
                    run_id=e.run_id, seq=e.seq, time=e.time, step_id=e.step_id, step_type=e.step_type
                ),
            )
            row = await self._open_step(s, e.step_id)
        assert row is not None
        started = row.started_at or e.time
        row.status = "succeeded"
        row.output = e.output
        row.finished_at = e.time
        row.duration_ms = max(int((e.time - started).total_seconds() * 1000), 0)
        self._step = None

    async def _tool_called(self, s: AsyncSession, e: ToolCalled) -> dict[str, Any]:
        step_row = self._step[0] if self._step else None
        step_id = self._step[1] if self._step else ""
        step_type = self._step[2] if self._step else ""
        if step_row is None:
            return {}
        engine_step = step_id if step_type == "tool" else f"{step_id}/turn-{self._iteration}"
        key = derive_idempotency_key(self.run_id, engine_step, e.call_id)
        row_id = new_id("call")
        s.add(
            m.ToolCall(
                id=row_id,
                run_id=self.run_id,
                step_row_id=step_row,
                tool_name=e.tool,
                tool_type=self.tool_types.get(e.tool, "rest"),
                args=e.arguments,
                attempts=1,
                idempotency_key=key,
                created_at=e.time,
            )
        )
        self._tool_rows[e.call_id] = (row_id, time.perf_counter())
        if step_type == "tool":
            await s.execute(
                update(m.RunStep)
                .where(m.RunStep.id == step_row)
                .values(rendered_input={"tool": e.tool, "args": e.arguments})
            )
        return {"idempotency_key": key}

    async def _tool_result(self, s: AsyncSession, e: ToolResult) -> None:
        entry = self._tool_rows.pop(e.call_id, None)
        if entry is None:
            return
        row_id, started = entry
        latency = int((time.perf_counter() - started) * 1000)
        row = await s.get(m.ToolCall, row_id)
        if row is None:
            return
        row.attempts = e.attempts
        row.latency_ms = latency
        if e.is_error:
            row.error = {"message": e.content.removeprefix("Error: ")}
        else:
            row.result = _parse(e.content)
        self.ctx.metrics.tool_call(e.tool, latency, "error" if e.is_error else None)

    async def _approval_requested(self, s: AsyncSession, e: ApprovalRequested) -> None:
        if self._step is not None and self._step[2] == "approval":
            await s.execute(
                update(m.RunStep)
                .where(m.RunStep.id == self._step[0])
                .values(rendered_input={"title": e.title, "payload": e.arguments})
            )

    # -- model calls -----------------------------------------------------------------------------------

    async def record_model_call(
        self,
        alias: str,
        model: str,
        messages: list[Message],
        tools: list[ToolSpec],
        settings: ModelSettings,
        response: ModelResponse | None,
        error: BaseException | None,
        latency_ms: int,
    ) -> None:
        call: dict[str, Any] = {
            "alias": alias,
            "model": response.model if response is not None and response.model else model,
            "request": None,
            "response": None,
            "prompt_tokens": response.usage.input_tokens if response is not None else None,
            "completion_tokens": response.usage.output_tokens if response is not None else None,
            "latency_ms": latency_ms,
        }
        if self.store_content:
            call["request"] = {
                "messages": [mm.model_dump(mode="json", exclude_none=True) for mm in messages],
                "tools": [t.name for t in tools],
                "settings": settings.model_dump(mode="json", exclude_none=True),
            }
            if response is not None:
                call["response"] = {
                    "text": response.text,
                    "tool_calls": [tc.model_dump(mode="json") for tc in response.tool_calls],
                    "finish_reason": response.finish_reason,
                }
            elif error is not None:
                call["response"] = {"error": str(error)}
        try:
            async with self._lock, self.ctx.db.session() as s:
                if self._step is None:
                    self._pending_models.append(call)
                    return
                await self._insert_model_call(s, self._step[0], call)
                if self.store_content and self._step[2] in ("llm", "agent"):
                    await self._rendered_prompt(s, messages)
        except Exception:
            log.exception("could not record a model call of run %s", self.run_id)

    async def _rendered_prompt(self, s: AsyncSession, messages: list[Message]) -> None:
        assert self._step is not None
        row = await s.get(m.RunStep, self._step[0])
        if row is None or row.rendered_input is not None:
            return
        system = next((mm.text for mm in messages if mm.role == "system"), None)
        prompt = next((mm.text for mm in reversed(messages) if mm.role == "user"), "")
        row.rendered_input = {"prompt": prompt, **({"system": system} if system else {})}

    async def _insert_model_call(self, s: AsyncSession, step_row: str, call: dict[str, Any]) -> None:
        s.add(
            m.LlmCall(
                run_id=self.run_id,
                step_row_id=step_row,
                model_alias=call["alias"],
                model=call["model"],
                request=call["request"],
                response=call["response"],
                prompt_tokens=call["prompt_tokens"],
                completion_tokens=call["completion_tokens"],
                latency_ms=call["latency_ms"],
            )
        )

    # -- end of a run segment ----------------------------------------------------------------------------

    async def close_open_steps(self, status: str, error: dict[str, Any] | None = None) -> None:
        """When a run pauses (``waiting``) or fails (``failed``), its open step rows follow."""
        async with self.ctx.db.session() as s:
            now = datetime.now(UTC)
            rows = (
                await s.execute(
                    select(m.RunStep).where(
                        m.RunStep.run_id == self.run_id, m.RunStep.status.in_(("running", "waiting"))
                    )
                )
            ).scalars()
            for row in rows:
                row.status = status
                if status == "failed":
                    row.error = error
                    row.finished_at = now
                    if row.started_at:
                        row.duration_ms = max(int((now - row.started_at).total_seconds() * 1000), 0)
            if status == "failed":
                pending = (
                    await s.execute(
                        select(m.ToolCall).where(
                            m.ToolCall.run_id == self.run_id,
                            m.ToolCall.result.is_(None),
                            m.ToolCall.error.is_(None),
                        )
                    )
                ).scalars()
                for call in pending:
                    call.error = {"message": "the call did not finish", "code": "INTERRUPTED"}
        self._step = None


class RecordingModel:
    """Wraps a model of the registry: every call is handed to the recorder (and still returned unchanged)."""

    def __init__(self, alias: str, model: Model, recorder: RunRecorder) -> None:
        self.alias = alias
        self.model = model
        self.recorder = recorder
        self.name = model.name

    @property
    def supports_native_output(self) -> bool:
        return bool(getattr(self.model, "supports_native_output", True))

    async def request(
        self, messages: list[Message], tools: list[ToolSpec], settings: ModelSettings
    ) -> ModelResponse:
        started = time.perf_counter()
        try:
            response = await self.model.request(messages, tools, settings)
        except BaseException as exc:
            await self.recorder.record_model_call(
                self.alias,
                self.name,
                messages,
                tools,
                settings,
                None,
                exc,
                int((time.perf_counter() - started) * 1000),
            )
            raise
        await self.recorder.record_model_call(
            self.alias,
            self.name,
            messages,
            tools,
            settings,
            response,
            None,
            int((time.perf_counter() - started) * 1000),
        )
        return response

    async def stream(
        self, messages: list[Message], tools: list[ToolSpec], settings: ModelSettings
    ) -> AsyncIterator[ModelDelta]:
        started = time.perf_counter()
        text_parts: list[str] = []
        calls: dict[int, dict[str, str]] = {}
        usage = None
        finish = None
        error: BaseException | None = None
        try:
            async for delta in self.model.stream(messages, tools, settings):
                if delta.text:
                    text_parts.append(delta.text)
                if delta.tool_call_index is not None:
                    slot = calls.setdefault(delta.tool_call_index, {"id": "", "name": "", "args": ""})
                    slot["id"] = delta.tool_call_id or slot["id"]
                    slot["name"] += delta.tool_call_name or ""
                    slot["args"] += delta.tool_call_arguments or ""
                if delta.usage is not None:
                    usage = delta.usage
                finish = delta.finish_reason or finish
                yield delta
        except BaseException as exc:
            error = exc
            raise
        finally:
            from atliq.agents.models.base import ToolCall, Usage

            tool_calls = []
            for index in sorted(calls):
                slot = calls[index]
                try:
                    args = json.loads(slot["args"]) if slot["args"] else {}
                except json.JSONDecodeError:
                    args = {"__invalid_json__": slot["args"]}
                tool_calls.append(
                    ToolCall(
                        id=slot["id"] or f"call_s{index}",
                        name=slot["name"],
                        arguments=args if isinstance(args, dict) else {"value": args},
                    )
                )
            response = ModelResponse(
                text="".join(text_parts) or None,
                tool_calls=tool_calls,
                usage=usage or Usage(),
                model=self.name,
                finish_reason=finish,
            )
            await self.recorder.record_model_call(
                self.alias,
                self.name,
                messages,
                tools,
                settings,
                response if error is None else None,
                error,
                int((time.perf_counter() - started) * 1000),
            )


_ = iso
