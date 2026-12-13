# Changelog

All notable changes to Atliq AgentBuilder. The project follows semantic versioning.

## [Unreleased]

- Platform mode (all of it off unless configured; standalone behaves as before): `BASE_PATH` mounts the service below a
  prefix such as `/builder` (links, redirects, cookie path, OpenAPI `servers`, docs, console routes and API and event-stream
  URLs); the console build is the same at `/` and below a prefix, because the backend injects the base path and the platform
  settings into `index.html` at request time. `PLATFORM_SESSION_KEY` makes the service accept the platform's `atliq_session`
  cookie (the user and roles come from the token), with a CSRF rule for state-changing calls made with that cookie.
  `PLATFORM_LOGIN_URL` sends an anonymous browser to the platform sign-in. `PLATFORM_URL` adds the product switcher and
  cross-product links: a pipeline picker on the knowledge tool form, a form prefilled from `?new=knowledge&collection=`, and
  an "Open in query log" link on knowledge tool calls. See `docs/operations.md`, "Behind the platform".
- The end-to-end run for the console can also run below `/builder` behind a small path-stripping proxy (`e2e/base-proxy.mjs`),
  and its sign-in helper sets the browser hint the console now expects.

- Built on the corrected SDK: an approval edit needs the original roles and separation of duties, budget windows work with
  `Workflow.from_spec`, runners keep the proxy variables, the RAG client sends `traceparent`, exports list secrets by
  name only and price the resolved model name. The platform's own workarounds for these were removed.
- Exports: `requirements.lock` is the fully pinned, hashed list resolved with `uv.lock`, and a project whose
  `requirements.lock` is only a starting point builds from its `uv.lock`, so an exported project deploys back. Agents without an
  `input_schema` get a sample input that fits their templates, so the generated tests pass.
- Approvals: an edit of the wrong type or value (or one the downstream tool would refuse) is a 422 instead of a 500; the same
  approver cannot approve twice; `decided_by` includes a rejecting approver.
- Console session: logout revokes the session, the logout cookie keeps the login attributes, and repeated failed logins get 429.
- Tool results and errors never carry the value of a secret the tool uses; `POST /v1/tools/{name}/test` accepts
  `<registry name>.<tool>`.
- A cursor of the wrong shape is a 422; a database that does not answer is a 503 within seconds; a runner that dies leaves no
  step `running`; the `refund-helper` example emits the same events as `approval-demo`.
- The image build copies the vendored design system into the console stage.

## [1.0.0] - 2026-11-30

First stable release.

- Code projects: upload an SDK Python project, build it from its lock file with a dry import of the entrypoint, and run it
  in a restricted subprocess per run or resume. Runs, approvals and traces look like those of spec agents; failed
  runs can be resumed from their last stored state; the egress allowlist is announced to an egress proxy when one is set.
- Export to code: any spec agent downloads as a complete project repository (spec, tools, guardrails, policies, budgets,
  tests, Dockerfile, CI) that behaves the same. Secrets are never exported.
- The console session endpoints (`/auth/login`, `/auth/logout`, `/auth/me`) and a build of the console served at `/`.
- Stable API: the committed `openapi/openapi.json` is checked in CI.

## [0.9.0] - 2026-10-26

- Approval policies with roles, counts, separation of duties and expiry; the approvals inbox shows the policy outcome and the
  evidence; an approval webhook with an HMAC signature.
- Decisions: approve, edit (only the editable fields, re-validated and re-evaluated) and reject with `on_reject`.

## [0.8.0] - 2026-10-05

- Guardrails and budgets: the SDK catalog on inputs, outputs and tool traffic; per-run limits and shared window limits
  (per agent, key, principal or claim) kept in Postgres; `GET /v1/budgets`.
- Principals on runs, forwarded as signed tokens to tools that ask for them.

## [0.7.0] - 2026-09-14

- OpenTelemetry spans following the GenAI agent conventions, OTLP export, metrics and JSON logs.
- Idempotency keys on run creation.

## [0.6.0] - 2026-08-24

- The visual workflow editor with a YAML tab, validation problems on the canvas and a test run panel.
- Agent versions that go live on save, history and rollback.

## [0.5.0] - 2026-08-03

- The knowledge tool for Atliq Enterprise RAG, with numbered citations.
- Tool registry settings: side effects, idempotency, retries, approval policy and timeouts.

## [0.4.0] - 2026-07-13

- The branch step and the JSON output of model steps.
- Conversations and message history for steps that ask for it.

## [0.3.0] - 2026-06-22

- Approval steps: runs pause without holding a worker and resume after the decision, also after a restart.
- Checkpoints in Postgres; recovery of interrupted runs on start.

## [0.2.0] - 2026-06-01

- MCP tools over Streamable HTTP, with discovery and revision fallback.
- Secrets, encrypted at rest and write-only.

## [0.1.0] - 2026-05-11

- Initial release: linear workflows of model and tool steps, REST tools, runs with stored history, API keys.
