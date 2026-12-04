# Concepts

| Concept | Meaning |
|---|---|
| **Agent** | A named, runnable thing. Its `source` is `spec` (a versioned document) or `project` (a deployed code project). Spec agents are identified by `metadata.id`, project agents by the manifest `name`. |
| **Version** | An immutable snapshot of a spec agent's document. The latest saved version is the live version. `PUT` creates the next one and makes it live; `rollback` creates a new version equal to an earlier one. |
| **Workflow** | A directed graph of steps with a start step. |
| **Step** | `llm`, `agent`, `tool`, `branch`, `approval` or `end`. |
| **Tool** | A callable capability in the registry: `rest`, `mcp` or `knowledge`. |
| **Guardrail** | A named check from the SDK catalog on inputs, outputs or tool calls. |
| **Budget** | Limits on tokens, cost, calls and time, per run and per window. |
| **Approval policy** | Rules deciding when a tool call or step needs a human, from whom, and how many. |
| **Principal** | The identity a run is made on behalf of: `{id, roles, claims}`. |
| **Run** | One execution of an agent with an input. |
| **Approval** | A human decision requested by a policy. |
| **Project** | An uploaded code project with versions and a build status. |
| **Secret** | A named, write-only value used by tool configurations and injected into projects. |
| **Model alias** | A name (for example `default`) mapped to a model endpoint in `config/models.yaml`. |

## Run lifecycle

`queued` -> `running` -> `waiting_approval` -> `queued` (after the decisions) -> `running` -> `succeeded`, `failed` or
`cancelled`. A run that waits for approval is stored and released; no worker is held. A restart re-queues every run that
was `running`; the engine resumes from `runs.state`.

Failures carry a code in `error.code`: `GUARDRAIL_TRIPPED`, `BUDGET_EXCEEDED`, `INVALID_INPUT`, `INVALID_MODEL_OUTPUT`,
`APPROVAL_REJECTED`, `TOOL_ERROR`, `MAX_STEPS_EXCEEDED`, `RUN_TIMEOUT`, `LLM_UNAVAILABLE`, `LLM_RATE_LIMITED`,
`LLM_TIMEOUT`, `RUNNER_EXITED` (code projects) and `CANCELLED`.

## Principals and authentication

`Authorization: Bearer <key>`. Keys come from `API_KEYS` as `name:key[:role1|role2]`, for example
`ops-bot:ab-key-1:finance_lead|ops,dev:ab-key-2`. The key's name is its identity; its roles are used when it decides
approvals. The console is one account (`UI_USER`, `UI_PASSWORD`, roles from `UI_ROLES`) with a session cookie that
authorizes the same calls.

A run is made on behalf of a principal. `POST /v1/agents/{id}/runs` accepts `principal: {id, roles, claims}`; when omitted
it is `{id: <key name>, roles: [], claims: {}}`. The principal is stored with the run and used by approval policies, budget
scopes and guardrails. It is sent to a tool only when the tool is registered with `forward_principal: true`, as a token
signed with `PRINCIPAL_SIGNING_KEY` (HS256, five minutes) in `X-Atliq-Principal` (REST) or `_meta["atliq/principal"]`
(MCP). Tool servers verify it with `atliq.agents.verify_principal` or any JWT library.

## Approvals

An approval has a **policy outcome**: the roles that may decide, how many approvers are needed, whether the requester is
excluded (separation of duties) and when it expires. The decision endpoint takes the approver from the calling key.

- `approve` records an approval from the caller. A distinct approver is needed for each of the required approvals.
- `edit` changes only the fields listed in `editable`; the new arguments are validated and the policy is evaluated again.
  The approval ends `edited`.
- `reject` rejects; the workflow follows `on_reject`, or the tool call fails.

The status stays `pending` until the required approvals exist, then `approved`, `edited` or `rejected`. A background task
every 30 seconds marks pending approvals past `expires_at` as `expired`; an expired approval counts as rejected.

## Idempotency

`POST /v1/agents/{id}/runs` accepts an `Idempotency-Key` header (up to 128 characters). A repeated key for the same agent
within 24 hours returns the original run (HTTP 200). Tool calls use the engine's derived key, `sha256(run_id:step_id:call_id)`,
sent as `Idempotency-Key` to write tools (REST header, and in MCP `_meta`): stable across retries, resumes and restarts.

## Budgets

Per-run limits come from `spec.budget`. Window limits come from `spec.budget.windows` (`{scope, window, max_cost,
max_total_tokens, ...}`, scope `agent`, `key`, `principal` or `claim:<name>`) and are shared by every run in the window. They
are enforced by the SDK's Postgres ledger, which reserves an estimate before each model call and reconciles it afterwards.
`GET /v1/budgets` lists the windows of live agents with the usage of the current bucket. `RUN_DEFAULT_MAX_TOTAL_TOKENS` and
`RUN_DEFAULT_MAX_COST` set a per-run budget for agents that declare none.
