"""Request and response models of the HTTP API. They follow the objects of ``atliq.agents.client``."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field

RunStatus = Literal["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled"]
ApprovalStatus = Literal["pending", "approved", "rejected", "edited", "expired"]


class Out(BaseModel):
    """Responses may grow fields without breaking clients."""

    model_config = ConfigDict(extra="allow", from_attributes=True)


# ------------------------------------------------------------------------------------------ system


class Health(BaseModel):
    status: str = "ok"
    version: str


class VersionInfo(BaseModel):
    version: str
    sdk_version: str
    mcp_revisions: list[str]
    llm_mode: str


class LoginIn(BaseModel):
    user: str
    password: str


class SessionInfo(BaseModel):
    user: str
    roles: list[str]


# ------------------------------------------------------------------------------------------ agents


class AgentRecord(Out):
    id: str
    name: str
    description: str | None = None
    live_version: int
    source: Literal["spec", "project"]
    project_id: str | None = None
    definition: dict[str, Any] | None = Field(
        default=None, description="The live document (spec agents only)."
    )
    last_run_status: RunStatus | None = None
    last_run_id: str | None = None
    last_run_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class AgentVersionRecord(Out):
    agent_id: str
    version: int
    definition: dict[str, Any]
    note: str | None = None
    created_by: str | None = None
    created_at: datetime
    live: bool = False


class Issue(BaseModel):
    path: str
    message: str
    code: str | None = None


class ValidationResult(BaseModel):
    valid: bool
    errors: list[Issue] = Field(default_factory=list)
    warnings: list[Issue] = Field(default_factory=list)


class RollbackIn(BaseModel):
    version: Annotated[int, Field(ge=1)]


# ------------------------------------------------------------------------------------------ runs


class PrincipalIn(BaseModel):
    id: str = Field(min_length=1, max_length=200)
    roles: list[str] = Field(default_factory=list)
    claims: dict[str, Any] = Field(default_factory=dict)


class RunCreate(BaseModel):
    input: Any = Field(description="The run input. Spec agents validate it against `spec.input_schema`.")
    principal: PrincipalIn | None = None
    conversation_id: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    wait: float = Field(
        default=0, ge=0, le=30, description="Seconds to wait for the run to finish (0 to 30)."
    )


class Usage(BaseModel):
    input_tokens: int = 0
    output_tokens: int = 0
    model_calls: int = 0
    tool_calls: int = 0


class RunRecord(Out):
    id: str
    agent_id: str
    source: Literal["spec", "project"]
    version: int
    status: RunStatus
    input: Any = None
    output: Any = None
    error: dict[str, Any] | None = None
    principal: dict[str, Any] = Field(default_factory=dict)
    current_step: str | None = None
    step_count: int = 0
    usage: Usage = Field(default_factory=Usage)
    cost: float = 0.0
    guardrails: list[dict[str, Any]] = Field(default_factory=list)
    active_ms: int = 0
    metadata: dict[str, Any] = Field(default_factory=dict)
    conversation_id: str | None = None
    trace_id: str | None = None
    created_by: str | None = None
    created_at: datetime
    started_at: datetime | None = None
    finished_at: datetime | None = None
    project_version: int | None = None


class ToolCallRecord(Out):
    id: str
    tool_name: str
    tool_type: str
    args: Any = None
    result: Any = None
    error: dict[str, Any] | None = None
    attempts: int = 1
    latency_ms: int | None = None
    idempotency_key: str | None = None
    created_at: datetime


class ModelCallRecord(Out):
    id: int
    model_alias: str
    model: str | None = None
    request: Any = None
    response: Any = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    latency_ms: int | None = None
    created_at: datetime


class RunStepRecord(Out):
    id: str
    run_id: str
    seq: int
    step_id: str
    type: str
    status: Literal["running", "waiting", "succeeded", "failed", "skipped"]
    attempt: int = 1
    rendered_input: Any = None
    output: Any = None
    error: dict[str, Any] | None = None
    tool_calls: list[ToolCallRecord] = Field(default_factory=list)
    model_calls: list[ModelCallRecord] = Field(default_factory=list)
    approval_id: str | None = None
    started_at: datetime | None = None
    finished_at: datetime | None = None
    duration_ms: int | None = None


class LogChunk(BaseModel):
    lines: list[str]
    status: RunStatus | None = None


# ------------------------------------------------------------------------------------------ approvals


class DecisionIn(BaseModel):
    decision: Literal["approve", "edit", "reject"]
    comment: str | None = Field(default=None, max_length=2000)
    edits: dict[str, Any] | None = Field(
        default=None, description="Only for `edit`: the changed payload fields."
    )


class DecisionEntry(Out):
    approver: str
    roles: list[str] = Field(default_factory=list)
    decision: Literal["approve", "edit", "reject"]
    comment: str | None = None
    edits: dict[str, Any] | None = None
    at: datetime | None = None


class PolicyOutcome(BaseModel):
    approvals_required: int
    roles: list[str]
    separation_of_duties: bool
    expires_at: datetime | None = None
    editable: list[str] = Field(default_factory=list)


class ApprovalRecord(Out):
    id: str
    run_id: str
    agent_id: str | None = None
    step_id: str
    kind: Literal["step", "tool_call", "budget"]
    status: ApprovalStatus
    title: str | None = None
    summary: str | None = None
    payload: Any = None
    editable: list[str] | None = None
    evidence: Any = None
    approvals_required: int = 1
    roles: list[str] = Field(default_factory=list)
    separation_of_duties: bool = False
    decisions: list[DecisionEntry] = Field(default_factory=list)
    decided_by: list[str] = Field(default_factory=list)
    decision_comment: str | None = None
    decided_payload: Any = None
    policy: PolicyOutcome | None = None
    requested_by: str | None = None
    expires_at: datetime | None = None
    created_at: datetime
    decided_at: datetime | None = None


# ------------------------------------------------------------------------------------------ tools and secrets

RetryOn = Literal["Timeout", "ConnectionFailed", "Http5xx", "Http429"]
_ALL_RETRY: list[RetryOn] = ["Timeout", "ConnectionFailed", "Http5xx", "Http429"]


class RetryConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_attempts: int = Field(default=3, ge=1, le=20)
    backoff_s: float = Field(default=0.5, ge=0)
    retry_on: list[RetryOn] = Field(default_factory=lambda: list(_ALL_RETRY))


class ToolIn(BaseModel):
    name: str | None = Field(
        default=None, pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,63}$", description="Required on create."
    )
    type: Literal["rest", "mcp", "knowledge"] | None = Field(default=None, description="Required on create.")
    description: str | None = None
    config: dict[str, Any]
    input_schema: dict[str, Any] | None = Field(
        default=None, description="JSON Schema of the arguments (rest tools). Defaults to any object."
    )


class ToolRecord(Out):
    id: str
    name: str
    type: Literal["rest", "mcp", "knowledge"]
    description: str | None = None
    config: dict[str, Any]
    input_schema: dict[str, Any] | None = None
    discovered: list[dict[str, Any]] | None = None
    created_at: datetime
    updated_at: datetime


class ToolTestIn(BaseModel):
    args: dict[str, Any] = Field(default_factory=dict)
    tool: str | None = Field(
        default=None, description="For an MCP server registered without `tool`: the server's tool to call."
    )


class ToolTestResult(BaseModel):
    ok: bool
    result: Any = None
    error: str | None = None
    latency_ms: int
    attempts: int = 1


class SecretIn(BaseModel):
    value: str = Field(min_length=1, max_length=65536)


class SecretInfo(BaseModel):
    name: str
    created_at: datetime
    updated_at: datetime


# ------------------------------------------------------------------------------------------ conversations


class ConversationIn(BaseModel):
    agent_id: str


class MessageRecord(Out):
    id: int
    role: Literal["user", "assistant"]
    content: str
    run_id: str | None = None
    created_at: datetime


class ConversationRecord(Out):
    id: str
    agent_id: str
    created_at: datetime
    messages: list[MessageRecord] = Field(default_factory=list)


# ------------------------------------------------------------------------------------------ models and budgets


class PriceInfo(BaseModel):
    input_per_million: float
    output_per_million: float
    currency: str


class ModelInfo(Out):
    alias: str
    provider: str
    configured_provider: str
    model: str | None = None
    base_url: str | None = None
    temperature: float | None = None
    max_tokens: int | None = None
    timeout_s: float | None = None
    supports_json_schema: bool | None = None
    fallback: list[str] = Field(default_factory=list)
    price: PriceInfo | None = None


class BudgetWindow(Out):
    agent_id: str | None = None
    scope: str = Field(description="The scope as written in the spec: agent, key, principal or claim:<name>.")
    scope_key: str = Field(description="The ledger scope that holds the usage, for example `tenant:acme`.")
    window: str
    bucket: str
    limits: dict[str, float] = Field(default_factory=dict)
    used: dict[str, float] = Field(default_factory=dict)


# ------------------------------------------------------------------------------------------ projects


class ProjectVersionRecord(Out):
    project_id: str
    version: int
    status: Literal["queued", "building", "ready", "failed"]
    manifest: dict[str, Any]
    archive_sha256: str
    build_log: str | None = None
    error: str | None = None
    created_by: str | None = None
    created_at: datetime
    built_at: datetime | None = None
    live: bool = False


class ProjectRecord(Out):
    id: str
    name: str
    description: str | None = None
    live_version: int | None = None
    build_status: Literal["queued", "building", "ready", "failed"] | None = Field(
        default=None, description="Status of the newest version."
    )
    version: int | None = Field(
        default=None, description="The newest version (the one an upload just created)."
    )
    status: str | None = None
    versions: list[ProjectVersionRecord] | None = None
    created_at: datetime
    updated_at: datetime
