# API

Base path `/v1`. The generated reference is the source of truth: Swagger UI at `/docs`, the document at `/openapi.json`
(a copy is committed as `openapi/openapi.json`). Request and response shapes follow the `atliq.agents.Client` of the SDK,
which works against the service unchanged.

## Conventions

- **Authentication.** `Authorization: Bearer <api key>`, or the console session cookie `atliq_session`. `/health` and the
  console's login need none.
- **Errors.** Every non-2xx response is `{"error": {"code", "message", "request_id", "details"}}`; codes are upper snake case
  (`AGENT_NOT_FOUND`, `VALIDATION_ERROR`, `APPROVER_NOT_ALLOWED`, `ALREADY_DECIDED`...). Statuses used: 400, 401, 403, 404, 409,
  413, 422, 429, 500, 502, 503. Validation failures are 422 `VALIDATION_ERROR` with `details: [{path, message}]`. Every response
  carries `X-Request-Id`.
- **Lists.** `limit` (default 50, maximum 200) and `cursor` (a cursor that was not issued by the list is 422); the answer is `{"data": [...], "next_cursor": ...}`.
- **Time.** UTC ISO-8601 with `Z`.
- **Ids.** Spec agents use their slug; everything else a prefixed ULID: `run_`, `stp_`, `tool_`, `cnv_`, `call_`, `prj_`. Approval
  ids are `apr_` followed by 20 hex characters derived from the run and the paused call, so a repeated pause never
  creates a second approval.

## Console session

`POST /auth/login {user, password}` checks `UI_USER` and `UI_PASSWORD`, answers `{user, roles}` and sets the `atliq_session`
cookie (HTTP only, `SameSite=Strict`, twelve hours; `Secure` when `COOKIE_SECURE=true`). `GET /auth/me` returns
`{user, roles}` (401 when signed out); `POST /auth/logout` clears the cookie and revokes the session, so a copied cookie stops working. After ten failed
logins from one address or for one user name within five minutes `POST /auth/login` answers 429 `RATE_LIMITED` with
`Retry-After` (counted per service process). A session acts with `UI_ROLES` and authorizes
every `/v1` call that an API key does.

## Runs

`POST /v1/agents/{id}/runs` takes `{input, principal?, conversation_id?, metadata?, wait?}` and answers 202 with the run
object, or 200 when `wait` (0 to 30 seconds) ended with a finished run or one waiting for approval, or when the
`Idempotency-Key` was seen before. The run object:

```json
{"id": "run_...", "agent_id": "...", "source": "spec", "version": 3, "status": "waiting_approval", "input": {}, "output": null,
 "error": null, "principal": {"id": "care-1", "roles": [], "claims": {}}, "current_step": "approve", "step_count": 4,
 "usage": {"input_tokens": 0, "output_tokens": 0, "model_calls": 1, "tool_calls": 1}, "cost": 0.0, "guardrails": [],
 "active_ms": 0, "metadata": {}, "conversation_id": null, "trace_id": "...", "created_by": "dev",
 "created_at": "...", "started_at": "...", "finished_at": null}
```

`GET /v1/runs` filters by `agent_id`, `status` (one or several, comma separated), `created_after` and `q` (a run id prefix).
`GET /v1/runs/{id}/steps` returns the steps with rendered inputs and outputs, their tool calls (arguments, result, attempts,
latency and the idempotency key) and model calls (request and response bodies unless `STORE_CONTENT=false`), and the
`approval_id` of approval steps. `POST /v1/runs/{id}/cancel` cancels a run (409 once it finished). `POST
/v1/runs/{id}/resume` resumes a failed project run. `GET /v1/runs/{id}/logs` returns `{lines, status}` for project runs.

## Events

`GET /v1/runs/{id}/events` is a server-sent event stream. Each message has `id` (the event's `seq`), `event` (its type) and
`data`, a JSON object with `type`, `run_id`, `seq`, `time` and the event's own fields:

| Type | Fields besides the envelope |
|---|---|
| `run.status` | `status` (`queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled`); on the last ones also `output`, `usage`, `cost`, `error`, `approvals` |
| `step.started` | `step_id`, `step_type` |
| `step.finished` | `step_id`, `step_type`, `output`, `next` |
| `tool.called` | `call_id`, `tool`, `arguments`, `idempotency_key` |
| `tool.result` | `call_id`, `tool`, `content`, `is_error`, `attempts` |
| `guardrail.checked` | `guardrail`, `placement`, `action`, `tripwire`, `reason`, `tool` |
| `approval.requested` | `approval_id`, `tool`, `call_id`, `arguments`, `required_roles`, `count`, `expires_at`, `kind`, `title` |
| `approval.decided` | `approval_id`, `status`, `approvers`, `comment` |
| `budget.warning` | `kind`, `limit`, `used`, `scope` |
| `model.requested` | `model`, `iteration`, `message_count` (model calls of `agent` steps) |

Past events are replayed first; `Last-Event-ID` skips the ones you already have. The stream ends after the final `run.status`:
`succeeded`, `failed`, `cancelled`, or `waiting_approval` (the engine released the run; reconnect with `Last-Event-ID` after the
decision to follow the rest). A comment line `: keep-alive` is sent every 15 seconds. Streamed model text is not stored.

## Approvals

`GET /v1/approvals` filters by `status` (comma separated), `agent_id` and `run_id`. An approval carries `kind` (`step`,
`tool_call` or `budget`), `title`, `summary`, `payload`, `editable`, `evidence` (the run input and prior step outputs, or the tool
call and its arguments), the policy outcome (`approvals_required`, `roles`, `separation_of_duties`, `expires_at`, also as
`policy`), `decisions` (`[{approver, roles, decision, comment, edits, at}]`), `decided_by` and `decided_payload`.

`POST /v1/approvals/{id}/decision` with `{decision: approve|edit|reject, comment?, edits?}`. 403 `APPROVER_NOT_ALLOWED` with
`details.reason` when the caller lacks a required role or is the run's principal under separation of duties; 409
`ALREADY_DECIDED` for a finished or expired approval; 422 `INVALID_EDIT` for a field that is not editable, a value of another type than the one it replaces (a number must stay a
number, and positive when it was positive) or arguments that no longer validate; a second `approve` from the same
approver is refused with 409 `ALREADY_DECIDED`. `decided_by` lists every approver who decided, a rejection included.

## Tools, secrets, projects, conversations

`POST /v1/tools` registers a `rest`, `mcp` or `knowledge` tool (an MCP server is asked for its tools, which are stored in
`discovered`; 502 `MCP_DISCOVERY_FAILED` when it cannot be reached). `POST /v1/tools/{name}/test {args}` calls a tool once (an MCP tool by the name a spec uses, `<registry name>.<tool>`)
and answers `{ok, result, error, latency_ms}`. `POST /v1/tools/{name}/refresh` re-discovers an MCP server. A tool used by the live
version of an agent cannot be deleted (409 `TOOL_IN_USE`). `PUT /v1/secrets/{name} {value}` is write-only; the list shows names and
times. `POST /v1/projects` is multipart (`archive`, `name`); see [code projects](projects.md). `POST /v1/conversations
{agent_id}` creates a conversation to pass as `conversation_id`. `GET /v1/models` lists the aliases (no keys) with prices and
`GET /v1/budgets` the window limits with their usage.

## Export

`POST /v1/agents/{id}/export?version=N&include_run_samples=true` returns `application/zip`: the project rendered by the SDK
(`atliq.toml`, `spec/agent.yaml`, `src/<package>/{agent,tools,guardrails,policies,budgets,settings}.py`, tests, Dockerfile,
compose, Makefile, CI, README), the bundled SDK wheel in `wheels/` with a `[tool.uv] find-links` entry, and `uv.lock` when it
could be resolved (otherwise the README tells you to run `uv lock`). Secrets are never exported: a `{{ secrets.name }}` becomes the
environment variable `NAME`, listed without a value in `.env.example` and in the manifest's `[runtime] env`. Sample inputs
come from up to 20 recent succeeded runs and carry no outputs.
