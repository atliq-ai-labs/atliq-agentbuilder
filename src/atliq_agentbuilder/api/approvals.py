"""Approvals: the inbox and decisions."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Query

from atliq_agentbuilder.api import schemas as sc
from atliq_agentbuilder.api.deps import CtxDep, error_responses
from atliq_agentbuilder.api.views import approval_view
from atliq_agentbuilder.core.auth import ActorDep
from atliq_agentbuilder.core.errors import not_found
from atliq_agentbuilder.core.pagination import CursorParam, LimitParam, Page
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform import approvals as approvals_svc

router = APIRouter(prefix="/v1/approvals", tags=["approvals"])


@router.get(
    "", response_model=Page[sc.ApprovalRecord], summary="List approvals", responses=error_responses(401)
)
async def list_approvals(
    ctx: CtxDep,
    actor: ActorDep,
    status: Annotated[
        str | None,
        Query(
            description="One status or several separated by commas (`pending`, `approved`, `rejected`, `edited`, `expired`)."
        ),
    ] = None,
    agent_id: Annotated[str | None, Query(description="Only approvals of runs of this agent.")] = None,
    run_id: Annotated[str | None, Query(description="Only approvals of this run.")] = None,
    limit: LimitParam = 50,
    cursor: CursorParam = None,
) -> Page[sc.ApprovalRecord]:
    async with ctx.db.session() as s:
        rows, nxt = await repo.list_approvals(
            s, limit, cursor, status=status, agent_id=agent_id, run_id=run_id
        )
    return Page[sc.ApprovalRecord](data=[approval_view(a, r) for a, r in rows], next_cursor=nxt)


@router.get(
    "/{approval_id}",
    response_model=sc.ApprovalRecord,
    summary="Get an approval",
    responses=error_responses(401, 404),
)
async def get_approval(approval_id: str, ctx: CtxDep, actor: ActorDep) -> sc.ApprovalRecord:
    """With the policy outcome (`policy`), the evidence and every decision so far."""
    async with ctx.db.session() as s:
        row = await repo.get_approval(s, approval_id)
        if row is None:
            raise not_found("APPROVAL_NOT_FOUND", f"No approval '{approval_id}'")
        run = await repo.get_run(s, row.run_id)
    return approval_view(row, run)


@router.post(
    "/{approval_id}/decision",
    response_model=sc.ApprovalRecord,
    summary="Decide an approval",
    responses=error_responses(401, 403, 404, 409, 422),
)
async def decide(approval_id: str, body: sc.DecisionIn, ctx: CtxDep, actor: ActorDep) -> sc.ApprovalRecord:
    """The approver is the calling key (its name and roles) or the console account.

    `approve` records an approval; `edit` changes only the `editable` fields, re-validates and evaluates the policy again;
    `reject` rejects. The approval stays `pending` until the required approvals exist. Errors: 403 `APPROVER_NOT_ALLOWED`
    (with the reason), 409 `ALREADY_DECIDED`, 422 `INVALID_EDIT`.
    """
    row = await approvals_svc.decide(ctx, approval_id, actor, body)
    async with ctx.db.session() as s:
        fresh = await repo.get_approval(s, row.id)
        assert fresh is not None
        run = await repo.get_run(s, fresh.run_id)
    return approval_view(fresh, run)
