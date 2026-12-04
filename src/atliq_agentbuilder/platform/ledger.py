"""The budget ledger (SDK ``PostgresBudgetLedger``) and the view behind ``GET /v1/budgets``."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from atliq.agents.budgets import PostgresBudgetLedger, window_bucket
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from atliq_agentbuilder.config import Settings
from atliq_agentbuilder.db import models as m

LIMIT_KINDS = ("cost", "total_tokens", "input_tokens", "output_tokens", "model_calls")


class Ledger:
    """Shared usage counters for budget windows. The SDK creates its tables on first use."""

    def __init__(self, settings: Settings) -> None:
        self.pg = PostgresBudgetLedger(settings.psycopg_dsn, min_size=1, max_size=8)

    async def ensure_schema(self) -> None:
        await self.pg.ensure_schema()

    async def close(self) -> None:
        await self.pg.close()


def _scope_pattern(scope: str, agent_id: str) -> tuple[str, bool]:
    """``(ledger scope or LIKE pattern, is_pattern)`` for a window scope written in a spec."""
    if scope == "agent":
        return f"agent:{agent_id}", False
    if scope == "principal":
        return "principal:%", True
    if scope == "key":
        return "key:%", True
    name = scope.split(":", 1)[1]
    return f"{name.replace('%', '').replace('_', chr(92) + '_')}:%", True


async def budget_windows(session: AsyncSession, now: datetime | None = None) -> list[dict[str, Any]]:
    """Every window a live spec agent declares, with the usage of its current bucket."""
    now = now or datetime.now(UTC)
    rows = (
        await session.execute(
            select(m.Agent.id, m.AgentVersion.definition)
            .join(
                m.AgentVersion,
                (m.AgentVersion.agent_id == m.Agent.id) & (m.AgentVersion.version == m.Agent.live_version),
            )
            .where(m.Agent.deleted_at.is_(None), m.Agent.source == "spec")
            .order_by(m.Agent.id)
        )
    ).all()
    out: list[dict[str, Any]] = []
    for agent_id, doc in rows:
        for w in (((doc or {}).get("spec") or {}).get("budget") or {}).get("windows", []) or []:
            window = w.get("window", "day")
            bucket = window_bucket(window, now)
            limits = {k: float(w[f"max_{k}"]) for k in LIMIT_KINDS if w.get(f"max_{k}") is not None}
            pattern, is_pattern = _scope_pattern(str(w["scope"]), agent_id)
            sql = (
                "SELECT scope, bucket, input_tokens, output_tokens, cost, model_calls FROM atliq_budget_usage "
                f"WHERE win = :win AND bucket = :bucket AND scope {'LIKE' if is_pattern else '='} :scope ORDER BY scope"
            )
            try:
                usage = (
                    await session.execute(text(sql), {"win": window, "bucket": bucket, "scope": pattern})
                ).all()
            except Exception:  # the SDK table does not exist yet: nothing has been used
                usage = []
            if not usage:
                out.append(
                    _entry(agent_id, w, pattern.replace("%", "*"), window, bucket, limits, (0, 0, 0.0, 0))
                )
            for scope_key, _bucket, i, o, cost, calls in usage:
                out.append(
                    _entry(
                        agent_id,
                        w,
                        scope_key,
                        window,
                        bucket,
                        limits,
                        (int(i), int(o), float(cost), int(calls)),
                    )
                )
    return out


def _entry(
    agent_id: str,
    w: dict[str, Any],
    scope_key: str,
    window: str,
    bucket: str,
    limits: dict[str, float],
    used: tuple[int, int, float, int],
) -> dict[str, Any]:
    i, o, cost, calls = used
    return {
        "agent_id": agent_id,
        "scope": w["scope"],
        "scope_key": scope_key,
        "window": window,
        "bucket": bucket,
        "limits": limits,
        "used": {
            "cost": cost,
            "total_tokens": float(i + o),
            "input_tokens": float(i),
            "output_tokens": float(o),
            "model_calls": float(calls),
        },
    }
