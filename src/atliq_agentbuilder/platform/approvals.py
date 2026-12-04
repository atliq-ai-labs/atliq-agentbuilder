"""Approvals: rows for the engine's approval requests, decisions, expiry and the webhook."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import hmac
import json
import logging
import math
import re
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

import httpx
import jsonschema
from atliq.agents.approvals import ApprovalDecision, ApprovalRequest, apply_decision
from atliq.agents.approvals.request import set_path
from atliq.agents.context import Principal
from atliq.agents.state import RunState
from atliq.errors import (
    ApprovalAlreadyDecided,
    ApproverNotAllowed,
    InvalidApprovalEdit,
    RunFailure,
    UnknownApproval,
)
from sqlalchemy.ext.asyncio import AsyncSession

from atliq_agentbuilder.api.schemas import DecisionIn
from atliq_agentbuilder.core.auth import Actor
from atliq_agentbuilder.core.errors import ApiError, conflict, forbidden, not_found, validation
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform.events import iso

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

log = logging.getLogger("atliq.approvals")

KIND_MAP = {"tool": "tool_call", "step": "step", "budget": "budget"}


def _step_id_of(req: ApprovalRequest) -> str:
    if req.kind == "step":
        return req.call_id.split(":", 1)[-1].split("#")[0]
    return req.call_id


def _summary_of(req: ApprovalRequest) -> str:
    if req.summary:
        return req.summary
    if req.kind == "tool":
        args = ", ".join(f"{k}={json.dumps(v, default=str)}" for k, v in list(req.arguments.items())[:6])
        return f"{req.tool}({args})"
    return req.title or ""


def _title_of(req: ApprovalRequest) -> str:
    if req.title:
        return req.title
    return f"Approve call to {req.tool}" if req.kind == "tool" else "Approval needed"


def _evidence(req: ApprovalRequest, run: m.Run, state: RunState) -> dict[str, Any]:
    if req.kind == "step":
        outputs = (state.workflow or {}).get("outputs", {})
        return {"input": run.input, "steps": {k: {"output": v} for k, v in outputs.items()}}
    if req.kind == "budget":
        return {"budget": dict(req.arguments), "input": run.input}
    return {
        "tool_call": {"tool": req.tool, "call_id": req.call_id, "arguments": dict(req.arguments)},
        "input": run.input,
    }


def _json(value: Any) -> Any:
    return json.loads(json.dumps(value, default=str))


async def sync_rows(
    s: AsyncSession,
    run: m.Run,
    requests: list[dict[str, Any]] | list[ApprovalRequest],
    state: RunState | dict[str, Any],
) -> list[m.Approval]:
    """Create a row for every pending request that has none. Row ids are the engine's approval ids, so the
    same pause always yields the same row."""
    st = state if isinstance(state, RunState) else RunState.model_validate(state)
    created: list[m.Approval] = []
    for raw in requests:
        req = raw if isinstance(raw, ApprovalRequest) else ApprovalRequest.model_validate(raw)
        if req.status != "pending" or await s.get(m.Approval, req.approval_id) is not None:
            continue
        row = m.Approval(
            id=req.approval_id,
            run_id=run.id,
            step_id=_step_id_of(req),
            kind=KIND_MAP.get(req.kind, req.kind),
            status="pending",
            title=_title_of(req),
            summary=_summary_of(req),
            payload=_json(req.target),
            editable=list(req.editable),
            evidence=_json(_evidence(req, run, st)),
            approvals_required=req.count,
            roles=list(req.required_roles),
            separation_of_duties=req.separation_of_duties,
            decisions=[],
            expires_at=req.expires_at,
            created_at=datetime.now(UTC),
        )
        s.add(row)
        created.append(row)
    if created:
        await s.flush()
    return created


def entry_to_decision(approval_id: str, entry: dict[str, Any]) -> ApprovalDecision:
    return ApprovalDecision(
        approval_id=approval_id,
        decision=entry["decision"],
        approver=Principal(entry["approver"], roles=entry.get("roles", [])),
        comment=entry.get("comment"),
        edits=entry.get("edits"),
        decided_at=datetime.fromisoformat(entry["at"].replace("Z", "+00:00")) if entry.get("at") else None,
    )


async def decisions_for_resume(s: AsyncSession, run: m.Run) -> list[ApprovalDecision]:
    """Every stored decision of the approvals the engine still sees as pending."""
    state = run.state or {}
    pending = {a["approval_id"] for a in state.get("approvals", []) if a.get("status") == "pending"}
    out: list[ApprovalDecision] = []
    for row in await repo.approvals_of_run(s, run.id):
        if row.id in pending:
            out.extend(entry_to_decision(row.id, d) for d in row.decisions)
    return out


# ------------------------------------------------------------------------------------------ webhook


def webhook_body(row: m.Approval, agent_id: str) -> bytes:
    payload = {
        "event": "approval.requested",
        "approval": {
            "id": row.id,
            "run_id": row.run_id,
            "agent_id": agent_id,
            "title": row.title,
            "summary": row.summary,
            "payload": row.payload,
            "editable": row.editable,
            "approvals_required": row.approvals_required,
            "roles": row.roles,
            "expires_at": iso(row.expires_at) if row.expires_at else None,
        },
    }
    return json.dumps(payload, separators=(",", ":"), default=str).encode()


def sign_webhook(secret: str, body: bytes) -> str:
    return hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


async def post_webhook(ctx: AppContext, rows: list[m.Approval], agent_id: str) -> None:
    """Post ``approval.requested`` for each new approval. Failures are logged and not retried."""
    url = ctx.settings.approval_webhook_url
    if not url:
        return
    for row in rows:
        body = webhook_body(row, agent_id)
        headers = {
            "Content-Type": "application/json",
            "X-Signature": sign_webhook(ctx.settings.approval_webhook_secret, body),
        }
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                response = await client.post(url, content=body, headers=headers)
            if response.status_code >= 400:
                log.warning("approval webhook for %s answered %s", row.id, response.status_code)
        except httpx.HTTPError as exc:
            log.warning("approval webhook for %s failed: %s", row.id, type(exc).__name__)
        except Exception:
            log.exception("approval webhook for %s could not be sent", row.id)


def fire_webhooks(ctx: AppContext, rows: list[m.Approval], agent_id: str) -> None:
    if rows and ctx.settings.approval_webhook_url:
        task = asyncio.ensure_future(post_webhook(ctx, rows, agent_id))
        ctx.background.add(task)
        task.add_done_callback(ctx.background.discard)


# ------------------------------------------------------------------------------------------ decisions


# ------------------------------------------------------------------------------------------ edit checks

_MISSING = object()


def _lookup(data: Any, path: str) -> Any:
    cur = data
    for part in path.split("."):
        if not isinstance(cur, Mapping) or part not in cur:
            return _MISSING
        cur = cur[part]
    return cur


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _check_value(path: str, old: Any, new: Any) -> None:
    """An edit keeps the type of the value it replaces (a number stays a finite number, positive when it was positive)."""
    if old is _MISSING or old is None:
        return
    if isinstance(old, bool):
        ok = isinstance(new, bool)
    elif _is_number(old):
        ok = _is_number(new) and math.isfinite(new)
        if ok and old > 0 and new <= 0:
            raise InvalidApprovalEdit(f"'{path}' must stay greater than zero")
    elif isinstance(old, str):
        ok = isinstance(new, str)
    elif isinstance(old, dict):
        ok = isinstance(new, dict)
    elif isinstance(old, list):
        ok = isinstance(new, list)
    else:
        ok = True
    if not ok:
        raise InvalidApprovalEdit(
            f"'{path}' must be of the same type as the value it replaces ({type(old).__name__})"
        )


def validate_edit_values(request: ApprovalRequest, edits: Mapping[str, Any]) -> dict[str, Any]:
    """Check each edited value against the current one and return the edited payload. Raises ``InvalidApprovalEdit``."""
    target = copy.deepcopy(request.target)
    for path, value in edits.items():
        parts = path.split(".")
        cur: Any = target
        for part in parts[:-1]:
            nxt = cur.get(part) if isinstance(cur, dict) else None
            if nxt is None:
                break
            if not isinstance(nxt, dict):
                raise InvalidApprovalEdit(f"'{path}' cannot be edited: '{part}' is not an object")
            cur = nxt
        _check_value(path, _lookup(request.target, path), value)
        set_path(target, path, value)
    return target


_PAYLOAD_REF = r"^\{\{\s*steps\.{step}\.output\.payload\.([\w.]+?)\s*\}\}$"


def validate_edit_downstream(
    request: ApprovalRequest,
    new_target: Mapping[str, Any],
    step_defs: Mapping[str, Mapping[str, Any]],
    tools: Mapping[str, Any],
) -> None:
    """For an approval step: the tool steps that take a payload field as an argument must still accept the edited value."""
    if request.kind != "step":
        return
    pattern = re.compile(_PAYLOAD_REF.replace("{step}", re.escape(_step_id_of(request))))
    for step in step_defs.values():
        tool = tools.get(str(step.get("tool"))) if step.get("type") == "tool" else None
        schema = getattr(tool, "parameters", None) if tool is not None else None
        if not isinstance(schema, dict):
            continue
        for key, template in (step.get("args") or {}).items():
            match = pattern.match(template) if isinstance(template, str) else None
            sub = (schema.get("properties") or {}).get(key)
            if match is None or not isinstance(sub, dict):
                continue
            value = _lookup(new_target, match.group(1))
            if value is _MISSING:
                continue
            errors = list(jsonschema.Draft202012Validator(sub).iter_errors(value))
            if errors:
                raise InvalidApprovalEdit(
                    f"'{match.group(1)}' is not accepted by '{step.get('tool')}' ({key}): {errors[0].message}"
                )


def _edited(decisions: list[ApprovalDecision] | list[Any]) -> bool:
    return any(d.decision == "edit" for d in decisions)


def _current_approvers(decisions: list[dict[str, Any]]) -> set[str]:
    """Who has approved (or edited) since the last edit; an edit starts the count again."""
    out: set[str] = set()
    for d in decisions:
        if d.get("decision") == "edit":
            out = {d["approver"]}
        elif d.get("decision") == "approve":
            out.add(d["approver"])
    return out


def _map_error(exc: Exception, row: m.Approval, actor: Actor) -> ApiError:
    if isinstance(exc, ApproverNotAllowed):
        return forbidden(
            str(exc),
            "APPROVER_NOT_ALLOWED",
            {
                "reason": str(exc),
                "required_roles": list(row.roles),
                "separation_of_duties": row.separation_of_duties,
                "approver": actor.name,
            },
        )
    if isinstance(exc, InvalidApprovalEdit):
        return validation(str(exc), [{"path": "edits", "message": str(exc)}], code="INVALID_EDIT")
    if isinstance(exc, ApprovalAlreadyDecided):
        return conflict("ALREADY_DECIDED", str(exc))
    if isinstance(exc, UnknownApproval):
        return not_found("APPROVAL_NOT_FOUND", str(exc))
    raise exc


async def decide(ctx: AppContext, approval_id: str, actor: Actor, body: DecisionIn) -> m.Approval:
    """Record a decision. The engine validates it (role, distinct approvers, separation of duties, edits); the
    run is re-queued once no approval of it is pending."""
    now = datetime.now(UTC)
    expired = False
    result: m.Approval | None = None
    queued = False
    async with ctx.db.session() as s:
        row = await repo.get_approval(s, approval_id, for_update=True)
        if row is None:
            raise not_found("APPROVAL_NOT_FOUND", f"No approval '{approval_id}'")
        run = await repo.get_run(s, row.run_id, for_update=True)
        assert run is not None
        if row.status != "pending":
            raise conflict("ALREADY_DECIDED", f"Approval {row.id} is already {row.status}")
        if row.expires_at is not None and row.expires_at <= now:
            row.status = "expired"
            row.decided_at = now
            queued = await _release_run(s, run, ctx)
            expired = True
        else:
            entry = {
                "approver": actor.name,
                "roles": list(actor.roles),
                "decision": body.decision,
                "comment": body.comment,
                "edits": body.edits,
                "at": iso(now),
            }
            new = ApprovalDecision(
                approval_id=row.id,
                decision=body.decision,
                approver=Principal(actor.name, roles=actor.roles),
                comment=body.comment,
                edits=body.edits,
                decided_at=now,
            )
            _precheck(row, run, actor, body.decision)
            if body.decision == "approve" and actor.name in _current_approvers(row.decisions):
                raise conflict(
                    "ALREADY_DECIDED",
                    f"'{actor.name}' has already approved {row.id}; another approver is needed",
                )
            prior = [entry_to_decision(row.id, d) for d in row.decisions]
            try:
                req = await ctx.engine.replay_decisions(s, run, row, [*prior, new])
            except (ApprovalAlreadyDecided, ApproverNotAllowed, InvalidApprovalEdit, UnknownApproval) as exc:
                raise _map_error(exc, row, actor) from exc
            row.decisions = [*row.decisions, entry]
            row.payload = _json(req.target)
            row.roles = list(req.required_roles)
            row.approvals_required = req.count
            row.separation_of_duties = req.separation_of_duties
            row.editable = list(req.editable)
            row.expires_at = req.expires_at
            if req.status == "approved":
                row.status = "edited" if _edited(req.decisions) else "approved"
            elif req.status in ("rejected", "expired"):
                row.status = req.status
            if row.status != "pending":
                row.decided_at = now
                row.decision_comment = next(
                    (d["comment"] for d in reversed(row.decisions) if d.get("comment")), None
                )
                row.decided_payload = _json(req.target)
                ctx.metrics.approval(row.status)
                queued = await _release_run(s, run, ctx)
        result = row
    if expired:
        ctx.metrics.approval("expired")
        if queued:
            ctx.scheduler.wake()
            ctx.supervisor.wake()
        raise conflict("ALREADY_DECIDED", f"Approval {approval_id} expired before it was decided")
    if queued:
        ctx.hub.notify(result.run_id)
        ctx.scheduler.wake()
        ctx.supervisor.wake()
    assert result is not None
    return result


def _precheck(row: m.Approval, run: m.Run, actor: Actor, decision: str) -> None:
    """The approver must hold a required role and, for ``approve`` and ``edit``, may not be the run's principal when
    separation of duties applies. The engine checks the rules of the *edited* payload for an ``edit``; this check
    holds the approver to the approval as it was requested, so an edit cannot be used to dodge the roles."""
    if row.roles and not any(r in actor.roles for r in row.roles):
        reason = f"approver '{actor.name}' lacks a required role (one of: {', '.join(row.roles)})"
        raise forbidden(
            reason,
            "APPROVER_NOT_ALLOWED",
            {
                "reason": reason,
                "required_roles": list(row.roles),
                "separation_of_duties": row.separation_of_duties,
                "approver": actor.name,
            },
        )
    principal_id = (run.principal or {}).get("id")
    if (
        decision != "reject"
        and row.separation_of_duties
        and principal_id is not None
        and actor.name == principal_id
    ):
        reason = f"separation of duties: '{actor.name}' started the run and cannot approve it"
        raise forbidden(
            reason,
            "APPROVER_NOT_ALLOWED",
            {
                "reason": reason,
                "required_roles": list(row.roles),
                "separation_of_duties": True,
                "approver": actor.name,
            },
        )


async def _release_run(s: AsyncSession, run: m.Run, ctx: AppContext) -> bool:
    """Re-queue a waiting run once none of its approvals is pending."""
    await s.flush()
    pending = [a for a in await repo.approvals_of_run(s, run.id) if a.status == "pending"]
    if pending or run.status != "waiting_approval":
        return False
    run.status = "queued"
    await repo.append_event(s, run.id, "run.status", {"status": "queued", "time": iso(datetime.now(UTC))})
    return True


async def expire_due(ctx: AppContext) -> int:
    """Expire pending approvals past ``expires_at`` (the call is treated as rejected) and re-queue their runs."""
    now = datetime.now(UTC)
    runs: set[str] = set()
    count = 0
    async with ctx.db.session() as s:
        for row in await repo.due_approvals(s, now):
            row.status = "expired"
            row.decided_at = now
            count += 1
            ctx.metrics.approval("expired")
            run = await repo.get_run(s, row.run_id, for_update=True)
            if run is not None and await _release_run(s, run, ctx):
                runs.add(run.id)
    for run_id in runs:
        ctx.hub.notify(run_id)
    if runs:
        ctx.scheduler.wake()
        ctx.supervisor.wake()
    return count


def replay_on_request(
    request: ApprovalRequest, decisions: list[ApprovalDecision], now: datetime
) -> ApprovalRequest:
    """Validate ``decisions`` on a copy of ``request`` without the engine (code projects and budget approvals):
    roles, distinct approvers, separation of duties, editable paths and expiry."""
    req = copy.deepcopy(request)
    for d in decisions:
        apply_decision(req, d, now=now)
    return req


_ = RunFailure
