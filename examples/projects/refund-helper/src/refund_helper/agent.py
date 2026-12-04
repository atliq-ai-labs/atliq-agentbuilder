"""The refund helper as code: tools, guardrails, a budget, an approval policy and the workflow.

It is the code project equivalent of the ``approval-demo`` agent: the same steps, the same approval rules and the
same tool calls. The platform runs ``agent`` (see ``atliq.toml``) in a restricted subprocess, one request per process.
"""

from __future__ import annotations

import os
from datetime import timedelta
from typing import Any

from atliq.agents import Allow, ApprovalPolicy, Approvers, Arg, Budget, RestTool, Rule
from atliq.agents.approvals import Tool as ToolName
from atliq.agents.budgets import InMemoryBudgetLedger, LedgerBudget
from atliq.agents.models import ModelRegistry, OpenAICompatible, PriceTable
from atliq.agents.models.mock import MockModel
from atliq.agents.workflow import Workflow
from atliq.guardrails import PII, Guardrails, PromptInjection, ToolAllowlist

TOOLS_URL = os.environ.get("TOOLS_URL", "http://localhost:8810").rstrip("/")

INPUT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "required": ["order_id", "message"],
    "properties": {"order_id": {"type": "string"}, "message": {"type": "string"}},
}


def build_tools() -> list[RestTool]:
    """The two tools, as REST calls to the tools server. ``issue_refund`` changes state, so it carries the
    idempotency key the engine derives for the call."""
    return [
        RestTool(
            "lookup_order",
            "GET",
            f"{TOOLS_URL}/tools/lookup_order",
            {"type": "object", "properties": {"order_id": {"type": "string"}}, "required": ["order_id"], "additionalProperties": False},
            description="Look up an order: its total and status.",
        ),
        RestTool(
            "issue_refund",
            "POST",
            f"{TOOLS_URL}/tools/issue_refund",
            {
                "type": "object",
                "properties": {"order_id": {"type": "string"}, "amount": {"type": "number"}},
                "required": ["order_id", "amount"],
                "additionalProperties": False,
            },
            description="Refund an amount on an order.",
            side_effects="write",
            idempotent=True,
        ),
    ]


def build_registry() -> ModelRegistry:
    """The platform injects the model endpoint; without one (a local or test run) the mock model answers."""
    base_url = os.environ.get("ATLIQ_MODEL_BASE_URL", "")
    if base_url:
        model: Any = OpenAICompatible(base_url=base_url, api_key=os.environ.get("ATLIQ_MODEL_API_KEY") or None, model="default")
    else:
        model = MockModel.default()
    return ModelRegistry({"default": model})


def build_policy() -> ApprovalPolicy:
    """Above 50000 two approvers (finance lead and CFO); above 5000 one finance lead; otherwise no human."""
    expires = timedelta(hours=24)
    return ApprovalPolicy(
        rules=[
            Rule(
                Arg("payload.amount").gt(50000),
                Approvers(roles=["finance_lead", "cfo"], count=2, separation_of_duties=True, expires_in=expires),
            ),
            Rule(
                Arg("payload.amount").gt(5000),
                Approvers(roles=["finance_lead"], count=1, separation_of_duties=True, expires_in=expires),
            ),
        ],
        default=Allow(),
    )


def build_guardrails() -> Guardrails:
    """The same five checks as the spec: input and output of the run, and the input and output of every tool call."""
    return Guardrails(
        input=[PromptInjection(), PII()],
        output=[PII()],
        tool_input=[ToolAllowlist(["lookup_order", "issue_refund"])],
        tool_output=[PromptInjection()],
    )


def build_tool_policy() -> ApprovalPolicy:
    """Agent-level policy for tool calls: a refund above 50000 needs two approvers, whoever asks for it."""
    return ApprovalPolicy(
        rules=[
            Rule(
                ToolName("issue_refund") & Arg("amount").gt(50000),
                Approvers(roles=["finance_lead", "cfo"], count=2, separation_of_duties=True, expires_in=timedelta(hours=24)),
            )
        ],
        default=Allow(),
    )


def build_ledger_budgets() -> list[LedgerBudget]:
    """A daily budget per tenant. A runner serves one request, so its ledger lives as long as the run."""
    return [LedgerBudget(InMemoryBudgetLedger(), scope="claim:tenant", window="day", max_cost=25.0, max_total_tokens=2_000_000)]


def build() -> Workflow:
    wf = Workflow(
        "refund-helper",
        model="default",
        registry=build_registry(),
        input_schema=INPUT_SCHEMA,
        instructions="You are a careful support assistant. Use only the information you are given.\n",
        tools=build_tools(),
        guardrails=build_guardrails(),
        budget=Budget(max_total_tokens=50000, max_cost=0.25, on_exceed="raise"),
        price_table=PriceTable({"default": (0.0, 0.0, "USD"), "mock": (0.0, 0.0, "USD")}),
        approvals=build_tool_policy(),
        ledgers=build_ledger_budgets(),
        description="Checks an order and issues a refund, with approval above a limit.",
    )
    wf.tool("lookup", "lookup_order", args={"order_id": "{{ input.order_id }}"}, next="classify")
    wf.llm(
        "classify",
        "Does this message ask for a refund? Message: {{ input.message }}",
        output="json",
        schema={"type": "object", "required": ["wants_refund"], "properties": {"wants_refund": {"type": "boolean"}}},
        next="route",
    )
    wf.branch("route", cases=[("{{ not steps.classify.output.wants_refund }}", "done_no")], default="approve")
    wf.approval(
        "approve",
        title="Approve refund",
        summary="Refund {{ steps.lookup.output.total }} on order {{ input.order_id }}",
        payload={"amount": "{{ steps.lookup.output.total }}"},
        editable=["amount"],
        policy=build_policy(),
        on_reject="done_rejected",
        next="refund",
    )
    wf.tool(
        "refund",
        "issue_refund",
        args={"order_id": "{{ input.order_id }}", "amount": "{{ steps.approve.output.payload.amount }}"},
        next="done_ok",
    )
    wf.end("done_ok", output={"status": "refunded", "refund": "{{ steps.refund.output }}"})
    wf.end("done_rejected", output={"status": "rejected"})
    wf.end("done_no", output={"status": "no_refund_requested"})
    return wf


#: The entrypoint named in ``atliq.toml``.
agent = build()
