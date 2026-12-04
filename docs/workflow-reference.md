# Workflow reference

An agent is a document. The engine is the Atliq SDK; its documentation is the authority on step semantics. This page
summarises what you write and what the platform adds.

```yaml
apiVersion: atliq.agentbuilder/v1
kind: Agent
metadata: {id: refund-helper, name: Refund helper, description: ...}     # id: slug [a-z0-9-]{3,48}
spec:
  model: default                       # a model alias from config/models.yaml
  instructions: |                      # the system prompt (a template)
    You are a careful support assistant.
  input_schema: {type: object, required: [order_id], properties: {order_id: {type: string}}}
  tools: [lookup_order, issue_refund]  # registry names; an MCP server's tools are ext.<tool>
  limits: {max_steps: 25, timeout_s: 300}
  budget: {max_total_tokens: 50000, on_exceed: raise, windows: [{scope: "claim:tenant", window: day, max_cost: 25.0}]}
  guardrails: {input: [{name: prompt_injection}], output: [{name: pii, config: {action: redact}}]}
  approvals: {policy: {rules: [...], default: allow}}      # for tool calls made by `agent` steps
  workflow: {start: lookup, steps: [...]}
  ui: {positions: {lookup: {x: 0, y: 0}}}                  # editor data only
```

The three examples in `examples/agents/` cover a knowledge tool and a model step (`faq-bot`), a branch on JSON output
(`triage`), and approvals with roles, counts and edits (`approval-demo`).

## Steps

| Type | Fields | Output |
|---|---|---|
| `llm` | `prompt`, `system?`, `model?`, `temperature?`, `max_tokens?`, `history?`, `output?` `{format: text\|json, schema?}`, `next` | `{text}` or the parsed JSON. Invalid JSON gets one retry with the error, then `INVALID_MODEL_OUTPUT`. |
| `agent` | `prompt`, `tools?`, `max_iterations?`, `system?`, `model?`, `history?`, `output?`, `next` | The tool-calling loop; as `llm` plus `tool_calls`. |
| `tool` | `tool`, `args`, `timeout_s?`, `retry?` `{max_attempts, backoff_s, retry_on}`, `on_error?` (`fail`/`continue`), `approval?`, `next` | The tool's result. |
| `branch` | `cases: [{when, next}]`, `default` | `{chosen}` |
| `approval` | `title`, `summary`, `payload?`, `editable?`, `policy?`, `timeout_s?`, `on_reject?`, `next` | `{decision, payload, approvers, comment}` |
| `end` | `output` | Ends the run with `output`. |

A step without `next` continues to the following step of the list.

## Templates

Strings in `prompt`, `system`, `args`, `summary`, `payload`, `when`, `output` and `instructions` are Jinja2 templates in a
sandbox. A value that is exactly one `{{ expression }}` keeps its type. Variables: `input`, `steps.<id>.output` (only for
steps that already ran), `run`, `conversation.history`, and in policy rules `tool`, `args`, `payload`, `principal`,
`metadata`, `usage`. Templates cannot call functions, and secrets are not available in them.

## Approval policies

```yaml
policy:
  rules:
    - when: "{{ payload.amount > 50000 }}"
      require: {roles: [finance_lead, cfo], count: 2, separation_of_duties: true, expires_in_s: 86400}
    - when: "{{ payload.amount > 5000 }}"
      require: {roles: [finance_lead], count: 1, separation_of_duties: true}
  default: allow                       # or {deny: reason}, or {require: {...}}
```

Rules run in order and the first match wins. A step with no policy always needs one approver of any role. A tool in the
registry can carry its own `approval` policy, checked first.

## What the platform adds

- **Validation.** `POST /v1/agents/validate` returns `{valid, errors, warnings}` with the `path` of each problem. A save runs
  the same checks and answers 422 with `details: [{path, message}]` when there are errors. Beyond the SDK's checks:
  unknown tool names, unknown model aliases, a `max_cost` limit for a model with no price, `mcp://` shorthands (register the
  server as a tool instead), connectors (`{toolkit: ...}`: 422 `CONNECTOR_NOT_AVAILABLE`, custom connectors run in code
  projects) and tools that forward the principal when no `PRINCIPAL_SIGNING_KEY` is set (422 `PRINCIPAL_SIGNER_REQUIRED`).
- **Tools** are referenced by registry name. An MCP tool registered without `tool` exposes each discovered tool as
  `<registry name>.<tool name>`.
- **Models.** Aliases come from `config/models.yaml`; with `LLM_MODE=mock` every alias answers with the SDK's mock
  responder: text is `"[mock] "` plus the first 80 characters of the prompt, JSON is generated from the schema (strings
  `"mock"`, numbers `0`, booleans `true`, arrays `[]`, objects with their required fields). A run's `metadata.mock_output`
  replaces the generated JSON.
- **Versions.** The first save is version 1; each `PUT` creates the next and makes it live immediately.

## Tools

| Type | Configuration | Notes |
|---|---|---|
| `rest` | `{method, url, headers?, query?, body?, response_path?, timeout_s?}` | `url`, `headers`, `query` and `body` are templates over `args.*` and `secrets.*`. A 2xx response is the result (JSON, or text); `response_path` (JSONPath) selects a part. |
| `mcp` | `{url, headers?, tool?}` | Streamable HTTP, revision 2026-07-28 first, then 2025-11-25. Registration lists the server's tools into `discovered`. |
| `knowledge` | `{base_url, api_key_secret, collection, top_k?, filters?}` | The SDK `KnowledgeTool` over a hosted pipeline of Atliq Enterprise RAG. Arguments `{query, filters?}`. |

Every tool also takes `side_effects` (`none`/`read`/`write`), `idempotent`, `retry`, `approval`, `timeout_s` and
`forward_principal` (REST and MCP). A write tool receives `Idempotency-Key`. Every REST and MCP call carries
`X-Atliq-Run-Id`, `X-Atliq-Step-Id`, `X-Atliq-Attempt` and a W3C `traceparent` (in MCP calls also in `_meta`). The run's
`metadata` is never sent to tools. Secrets are referenced as `{{ secrets.name }}` (names like variables: letters, digits and
`_`) in tool configurations only, decrypted when a run starts, and never written to logs, `tool_calls`, spans or exports.

## Guardrail catalog

`prompt_injection`, `pii`, `secrets`, `topic`, `content_safety`, `grounding`, `schema`, `regex`, `max_length`,
`tool_allowlist`, `tool_args`, at the placements `input`, `output`, `tool_input` and `tool_output`. Every check is stored
as a `guardrail.checked` event and in `runs.guardrail_results`. A blocking trip fails the run with `GUARDRAIL_TRIPPED` and
`error.details` `{guardrail, reason, action, info}`. Guardrails that use a model use the alias in their configuration
(default: the agent's) and count against the budget.
