"""Runs spec agents with the SDK ``Workflow`` engine.

The engine is the SDK: this module builds a ``Workflow`` from the live version of a spec (registry tools, the
spec's guardrails, budget and approval policies, the model registry), runs or resumes it for one run row, and
maps what comes out (events, state, results and failures) onto the platform's tables.
"""

from __future__ import annotations

import asyncio
import copy
import logging
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from atliq.agents.approvals import ApprovalDecision, ApprovalRequest
from atliq.agents.budgets import Budget
from atliq.agents.context import Principal
from atliq.agents.models.base import Message
from atliq.agents.principal import PrincipalSigner
from atliq.agents.state import RunState
from atliq.agents.tools import Tool, to_jsonable
from atliq.agents.workflow import Workflow
from atliq.errors import (
    ApprovalAlreadyDecided,
    ApprovalRejected,
    ApproverNotAllowed,
    AtliqError,
    BudgetExceeded,
    ConfigurationError,
    GuardrailTripped,
    InputValidationError,
    InvalidApprovalEdit,
    ModelError,
    RunFailure,
    ToolError,
    UnknownApproval,
)
from sqlalchemy.ext.asyncio import AsyncSession

from atliq_agentbuilder.core.errors import llm_error_code
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform import approvals as approvals_mod
from atliq_agentbuilder.platform import outcomes
from atliq_agentbuilder.platform.checkpointer import RunCheckpointer
from atliq_agentbuilder.platform.recorder import RecordingModel, RunRecorder
from atliq_agentbuilder.platform.tool_registry import ToolBuilder, secret_refs

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

log = logging.getLogger("atliq.engine")

#: Conversation messages given to steps with ``history: true`` (section 7.7).
HISTORY_MESSAGES = 20


# ------------------------------------------------------------------------------------------ conversation history


class ConversationStore:
    """SDK ``SessionStore`` over the ``messages`` table: the last 20 messages before the current run. The
    platform appends the user and assistant messages itself, so ``append`` and ``replace`` do nothing."""

    def __init__(self, ctx: AppContext, run_id: str) -> None:
        self._ctx = ctx
        self._run_id = run_id

    async def load(self, session_id: str) -> list[Message]:
        async with self._ctx.db.session() as s:
            rows = await repo.conversation_messages(s, session_id, HISTORY_MESSAGES, exclude_run=self._run_id)
        return [Message.user(r.content) if r.role == "user" else Message.assistant(r.content) for r in rows]

    async def append(self, session_id: str, messages: list[Message]) -> None:
        return None

    async def replace(self, session_id: str, messages: list[Message]) -> None:
        return None


# ------------------------------------------------------------------------------------------ errors


def error_from_exception(exc: BaseException) -> dict[str, Any]:
    """The ``runs.error`` object of a failure: ``{code, message, details}``."""
    if isinstance(exc, GuardrailTripped):
        result = exc.result
        return {
            "code": "GUARDRAIL_TRIPPED",
            "message": str(exc),
            "details": {
                "guardrail": exc.guardrail,
                "reason": getattr(result, "reason", None),
                "action": getattr(result, "action", "block"),
                "info": to_jsonable(getattr(result, "details", None)),
            },
        }
    if isinstance(exc, BudgetExceeded):
        return {
            "code": "BUDGET_EXCEEDED",
            "message": str(exc),
            "details": {"kind": exc.kind, "limit": exc.limit, "used": exc.used, "scope": exc.scope},
        }
    if isinstance(exc, ModelError):
        code = llm_error_code(exc.status, str(exc))
        return {
            "code": code,
            "message": str(exc),
            "details": {"status": exc.status, "retryable": exc.retryable},
        }
    if isinstance(exc, ApprovalRejected):
        return {
            "code": "APPROVAL_REJECTED",
            "message": str(exc),
            "details": {"approval_id": exc.approval_id, "tool": exc.tool},
        }
    if isinstance(exc, InputValidationError):
        return {"code": "INVALID_INPUT", "message": str(exc), "details": to_jsonable(exc.errors)}
    if isinstance(exc, RunFailure):
        return {"code": exc.code, "message": str(exc), "details": None}
    if isinstance(exc, ToolError):
        return {"code": "TOOL_ERROR", "message": exc.message, "details": {"retryable": exc.retryable}}
    if isinstance(exc, ConfigurationError):
        return {"code": exc.code, "message": str(exc), "details": None}
    if isinstance(exc, AtliqError):
        return {
            "code": getattr(exc, "code", None) or type(exc).__name__.upper(),
            "message": str(exc),
            "details": None,
        }
    return {"code": "INTERNAL_ERROR", "message": f"{type(exc).__name__}: {exc}", "details": None}


# ------------------------------------------------------------------------------------------ building


@dataclass
class BuiltWorkflow:
    workflow: Workflow
    builder: ToolBuilder
    tool_types: dict[str, str] = field(default_factory=dict)
    step_defs: dict[str, dict[str, Any]] = field(default_factory=dict)
    checkpointer: RunCheckpointer | None = None
    tools: dict[str, Tool] = field(default_factory=dict)

    async def close(self) -> None:
        await self.builder.close()


def referenced_tool_names(doc: Mapping[str, Any]) -> list[str]:
    return [t for t in (doc.get("spec", {}).get("tools") or []) if isinstance(t, str)]


def _registry_row_for(name: str, rows: Mapping[str, m.Tool]) -> m.Tool | None:
    if name in rows:
        return rows[name]
    head = name.split(".", 1)[0]
    row = rows.get(head)
    return row if row is not None and row.type == "mcp" else None


class Engine:
    """Everything the platform does with the SDK engine for spec agents."""

    def __init__(self, ctx: AppContext) -> None:
        self.ctx = ctx

    # -- the workflow ----------------------------------------------------------------------------------

    def default_budget(self, doc: Mapping[str, Any]) -> Budget | None:
        """``RUN_DEFAULT_MAX_*`` applies to agents whose spec sets no per-run limit."""
        cfg = self.ctx.settings
        section = doc.get("spec", {}).get("budget") or {}
        if any(k.startswith("max_") for k in section):
            return None
        if cfg.default_run_max_total_tokens is None and cfg.default_run_max_cost is None:
            return None
        return Budget(max_total_tokens=cfg.default_run_max_total_tokens, max_cost=cfg.default_run_max_cost)

    async def tools_for(
        self, doc: Mapping[str, Any], builder_factory: Any | None = None
    ) -> tuple[ToolBuilder, dict[str, Tool], dict[str, str]]:
        names = referenced_tool_names(doc)
        async with self.ctx.db.session() as s:
            rows = {t.name: t for t in await repo.all_tools(s)}
        used: dict[str, m.Tool] = {}
        for name in names:
            row = _registry_row_for(name, rows)
            if row is None:
                raise ConfigurationError(f"tool '{name}' is not in the registry", "UNKNOWN_TOOL")
            used[row.name] = row
        wanted: set[str] = set()
        for row in used.values():
            wanted |= secret_refs(row.config)
        secrets = await self.ctx.secrets.load(sorted(wanted))
        builder = ToolBuilder(secrets)
        tools: dict[str, Tool] = {}
        types: dict[str, str] = {}
        for row in used.values():
            for tool in builder.build(row):
                tools[tool.name] = tool
                types[tool.name] = row.type
        return builder, tools, types

    async def build_workflow(
        self,
        doc: Mapping[str, Any],
        run: m.Run | None,
        *,
        recorder: RunRecorder | None = None,
        checkpointer: RunCheckpointer | None = None,
        traced: bool = True,
    ) -> BuiltWorkflow:
        ctx = self.ctx
        builder, tools, types = await self.tools_for(doc)
        mock_output = (run.metadata_ or {}).get("mock_output") if run is not None else None
        wrap = (lambda alias, model: RecordingModel(alias, model, recorder)) if recorder is not None else None
        registry = ctx.models.registry(mock_output=mock_output, wrap=wrap)
        key = ctx.settings.principal_key_bytes
        kwargs: dict[str, Any] = {
            "tools": tools,
            "registry": registry,
            "ledger": ctx.ledger.pg,
            "price_table": ctx.prices,
            "principal_signer": PrincipalSigner(key) if key else None,
            "checkpointer": checkpointer,
        }
        if traced:
            kwargs["tracer"] = ctx.telemetry.tracer
        if run is not None and run.conversation_id:
            kwargs["session_store"] = ConversationStore(ctx, run.id)
        default = self.default_budget(doc)
        if default is not None:
            kwargs["budget"] = default
        try:
            workflow = Workflow.from_spec(dict(doc), **kwargs)
        except BaseException:
            await builder.close()
            raise
        step_defs = {s["id"]: s for s in doc.get("spec", {}).get("workflow", {}).get("steps", [])}
        return BuiltWorkflow(workflow, builder, types, step_defs, checkpointer, tools)

    # -- decisions -------------------------------------------------------------------------------------

    async def replay_decisions(
        self, s: AsyncSession, run: m.Run, row: m.Approval, decisions: list[ApprovalDecision]
    ) -> ApprovalRequest:
        """Apply ``decisions`` to a copy of the run's state and return the resulting request. Raises the SDK's
        approval errors without changing anything stored."""
        state_doc = run.state or {}
        if "run_id" not in state_doc:
            raise ConfigurationError("the run has no stored state", "NO_STATE")
        state = RunState.model_validate(copy.deepcopy(state_doc))
        request = state.approval_for(row.id)
        if request is None:
            raise UnknownApproval(f"no approval {row.id} in run {run.id}")
        now = datetime.now(UTC)
        last = decisions[-1] if decisions else None
        edits = last.edits if last is not None and last.decision == "edit" else None
        try:
            if edits is not None:
                approvals_mod.validate_edit_values(request, edits)
            if run.source != "spec" or request.kind == "budget":
                return approvals_mod.replay_on_request(request, decisions, now)
            version = await repo.get_agent_version(s, run.agent_id, run.version)
            if version is None:
                raise ConfigurationError("the agent version of this run no longer exists", "UNKNOWN_VERSION")
            built = await self.build_workflow(
                version.definition, run, recorder=None, checkpointer=None, traced=False
            )
            try:
                if edits is not None:
                    edited = approvals_mod.validate_edit_values(request, edits)
                    approvals_mod.validate_edit_downstream(request, edited, built.step_defs, built.tools)
                from atliq.agents.workflow.workflow import _WorkflowRun

                runner = _WorkflowRun(built.workflow, state, None, [])
                try:
                    await runner.apply_decisions(decisions)
                except RunFailure:
                    pass  # a rejection that fails the run: the decision itself was valid
            finally:
                await built.close()
        except (
            ApprovalAlreadyDecided,
            ApproverNotAllowed,
            InvalidApprovalEdit,
            UnknownApproval,
            ConfigurationError,
        ):
            raise
        except Exception as exc:
            if edits is None:
                raise
            # the edited value broke the policy or a template (for example a string compared with a number)
            raise InvalidApprovalEdit(
                f"the edited value cannot be used: {type(exc).__name__}: {exc}"
            ) from exc
        done = state.approval_for(row.id)
        assert done is not None
        return done

    # -- running ---------------------------------------------------------------------------------------

    async def execute(self, run_id: str) -> None:
        """Run (or resume) one claimed spec run to its next stopping point: finished, failed or waiting."""
        ctx = self.ctx
        async with ctx.db.session() as s:
            run = await repo.get_run(s, run_id)
            if run is None:
                return
            version = await repo.get_agent_version(s, run.agent_id, run.version)
        recorder = RunRecorder(ctx, run)
        checkpointer = RunCheckpointer(ctx.db, run_id)
        built: BuiltWorkflow | None = None
        state: RunState | None = None
        try:
            if version is None:
                raise ConfigurationError("the agent version of this run no longer exists", "UNKNOWN_VERSION")
            built = await self.build_workflow(
                version.definition, run, recorder=recorder, checkpointer=checkpointer
            )
            recorder.tool_types = built.tool_types
            recorder.step_defs = built.step_defs
            workflow = built.workflow
            engine_metadata = {
                **(run.metadata_ or {}),
                **({"api_key_id": run.created_by} if run.created_by else {}),
            }
            if run.state and "run_id" in run.state:
                state = RunState.model_validate(run.state)
                async with ctx.db.session() as s:
                    decisions = await approvals_mod.decisions_for_resume(s, run)
                result = await workflow.resume(state, decisions, stream=recorder.handle)
            else:
                principal = run.principal or {}
                result = await workflow.run(
                    run.input,
                    run_id=run.id,
                    principal=Principal(
                        principal.get("id", run.created_by or "anonymous"),
                        principal.get("roles", ()),
                        principal.get("claims", {}),
                    ),
                    metadata=engine_metadata,
                    session=run.conversation_id,
                    stream=recorder.handle,
                )
            if result.status == "awaiting_approval":
                await self._pause(run, result.state, recorder)
            else:
                await self._succeed(run, result.state, to_jsonable(result.output), result.note)
        except asyncio.CancelledError:
            if ctx.stopping:
                raise  # the run stays ``running``: it is re-queued at the next start
            await recorder.close_open_steps(
                "failed", {"code": "CANCELLED", "message": "the run was cancelled"}
            )
            await self._cancelled(run)
            raise
        except Exception as exc:
            final = checkpointer.last_state
            error = error_from_exception(exc)
            if error["code"] == "INTERNAL_ERROR":
                log.exception("run %s failed with an unexpected error", run_id)
            await recorder.close_open_steps("failed", {"code": error["code"], "message": error["message"]})
            await self._fail(run, error, final)
        finally:
            if built is not None:
                await built.close()

    # -- outcomes --------------------------------------------------------------------------------------

    async def _pause(self, run: m.Run, state: RunState, recorder: RunRecorder) -> None:
        await recorder.close_open_steps("waiting")
        await outcomes.waiting(
            self.ctx,
            run.id,
            outcomes.state_json(state) or {},
            [a.model_dump(mode="json") for a in state.pending_approvals()],
        )

    async def _succeed(self, run: m.Run, state: RunState, output: Any, note: str | None) -> None:
        await outcomes.succeeded(self.ctx, run.id, output, outcomes.state_json(state), note=note)

    async def _fail(self, run: m.Run, error: dict[str, Any], state: RunState | None) -> None:
        await outcomes.failed(self.ctx, run.id, error, outcomes.state_json(state))

    async def _cancelled(self, run: m.Run) -> None:
        await outcomes.cancelled(self.ctx, run.id)
