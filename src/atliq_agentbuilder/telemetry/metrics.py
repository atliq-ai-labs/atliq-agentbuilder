"""Counters and histograms (section 14). They are no-ops until a meter provider is configured."""

from __future__ import annotations

from typing import Any


class Metrics:
    """Run, model call, tool call, guardrail, approval and budget metrics."""

    def __init__(self, meter_provider: Any | None = None) -> None:
        from opentelemetry import metrics as otel_metrics

        meter = (
            meter_provider.get_meter("atliq.agentbuilder")
            if meter_provider is not None
            else otel_metrics.get_meter("atliq.agentbuilder")
        )
        self.runs = meter.create_counter("atliq.runs", unit="1", description="Finished runs by status")
        self.run_duration = meter.create_histogram(
            "atliq.run.duration", unit="s", description="Active run time"
        )
        self.run_cost = meter.create_histogram("atliq.run.cost", unit="USD", description="Cost per run")
        self.model_calls = meter.create_histogram(
            "atliq.run.model_calls", unit="1", description="Model calls per run"
        )
        self.tool_calls = meter.create_histogram(
            "atliq.run.tool_calls", unit="1", description="Tool calls per run"
        )
        self.tool_duration = meter.create_histogram(
            "atliq.tool.duration", unit="ms", description="Tool call duration"
        )
        self.guardrails = meter.create_counter(
            "atliq.guardrail.checks", unit="1", description="Guardrail results"
        )
        self.approvals = meter.create_counter("atliq.approvals", unit="1", description="Approvals by outcome")
        self.budget_used = meter.create_gauge(
            "atliq.budget.usage", unit="1", description="Usage of a budget window"
        )

    def run_finished(
        self, status: str, agent_id: str, *, duration_s: float, cost: float, model_calls: int, tool_calls: int
    ) -> None:
        attrs = {"status": status, "agent": agent_id}
        self.runs.add(1, attrs)
        self.run_duration.record(duration_s, attrs)
        self.run_cost.record(cost, attrs)
        self.model_calls.record(model_calls, attrs)
        self.tool_calls.record(tool_calls, attrs)

    def tool_call(self, tool: str, duration_ms: float, error_type: str | None) -> None:
        self.tool_duration.record(duration_ms, {"tool": tool, "error_type": error_type or "none"})

    def guardrail(self, name: str, action: str) -> None:
        self.guardrails.add(1, {"guardrail": name, "action": action})

    def approval(self, outcome: str) -> None:
        self.approvals.add(1, {"outcome": outcome})

    def budget(self, window: str, scope: str, kind: str, used: float) -> None:
        self.budget_used.set(used, {"window": window, "scope": scope, "kind": kind})
