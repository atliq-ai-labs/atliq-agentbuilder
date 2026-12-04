"""Conversations: the history that steps with ``history: true`` receive."""

from __future__ import annotations

from fastapi import APIRouter

from atliq_agentbuilder.api import schemas as sc
from atliq_agentbuilder.api.deps import CtxDep, error_responses
from atliq_agentbuilder.core.auth import ActorDep
from atliq_agentbuilder.core.errors import not_found
from atliq_agentbuilder.core.ids import new_id
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo

router = APIRouter(prefix="/v1/conversations", tags=["conversations"])


@router.post(
    "",
    response_model=sc.ConversationRecord,
    status_code=201,
    summary="Create a conversation",
    responses=error_responses(401, 404),
)
async def create_conversation(body: sc.ConversationIn, ctx: CtxDep, actor: ActorDep) -> sc.ConversationRecord:
    """A run created with `conversation_id` appends the user message (`input.message`) and, on success, the assistant
    text (`output.text` or `output.message`). Steps with `history: true` receive the last 20 messages."""
    async with ctx.db.session() as s:
        if await repo.get_agent(s, body.agent_id) is None:
            raise not_found("AGENT_NOT_FOUND", f"No agent '{body.agent_id}'")
        conv = m.Conversation(id=new_id("cnv"), agent_id=body.agent_id)
        s.add(conv)
        await s.flush()
        await s.refresh(conv)
    return sc.ConversationRecord(id=conv.id, agent_id=conv.agent_id, created_at=conv.created_at, messages=[])


@router.get(
    "/{conversation_id}",
    response_model=sc.ConversationRecord,
    summary="Get a conversation",
    responses=error_responses(401, 404),
)
async def get_conversation(conversation_id: str, ctx: CtxDep, actor: ActorDep) -> sc.ConversationRecord:
    async with ctx.db.session() as s:
        conv = await s.get(m.Conversation, conversation_id)
        if conv is None:
            raise not_found("CONVERSATION_NOT_FOUND", f"No conversation '{conversation_id}'")
        rows = await repo.conversation_messages(s, conversation_id)
    return sc.ConversationRecord(
        id=conv.id,
        agent_id=conv.agent_id,
        created_at=conv.created_at,
        messages=[
            sc.MessageRecord(id=r.id, role=r.role, content=r.content, run_id=r.run_id, created_at=r.created_at)  # type: ignore[arg-type]
            for r in rows
        ],
    )
