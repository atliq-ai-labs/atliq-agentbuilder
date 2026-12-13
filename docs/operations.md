# Operations

## Run it

`make up` starts the service and its Postgres (`docker compose up -d --build`; copy `.env.example` to `.env` first). The
service waits for the database, applies the Alembic migrations (`uv run alembic upgrade head`) and listens on port 8702.
`make up-examples` adds the example tools server on 8810. `GET /health` answers `{"status":"ok","version":"1.0.0"}` after a
database check.

| Service | Host port | Container port | Memory limit |
|---|---|---|---|
| atliq-agentbuilder | 8702 | 8702 | 768 MB (room for one or two project runners) |
| postgres | 5434 | 5432 | 512 MB |
| example-tools (profile `examples`) | 8810 | 8810 | 128 MB |

Volumes: `pgdata` (the database) and `appdata` mounted at `/data` (project archives and environments under
`/data/projects`, the generated secrets key `/data/secrets.key`). The image is built for linux/amd64 and linux/arm64.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | none | SQLAlchemy URL for Postgres (`postgresql+psycopg://...`) |
| `API_KEYS` | none | `name:key[:role1\|role2]` entries separated by commas |
| `UI_USER`, `UI_PASSWORD`, `UI_ROLES` | `admin`, `admin`, empty | Console account and its roles |
| `SECRETS_KEY` | generated | Base64 Fernet key; when empty a key is generated into `/data/secrets.key` and a warning is logged |
| `MODELS_FILE`, `PRICES_FILE` | `/app/config/models.yaml`, `/app/config/prices.yaml` | Model aliases and prices (USD per million tokens; `model` may be a glob such as `*`) |
| `LLM_MODE` | `mock` | `mock` or `live` |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | empty | Referenced by `models.yaml` |
| `WORKERS` | `4` | Concurrent spec-agent run workers |
| `STORE_CONTENT` | `true` | Store model request and response bodies (and rendered prompts) |
| `PROJECTS_DIR`, `PROJECT_WORKERS`, `PROJECT_MEMORY_MB`, `PROJECT_TIMEOUT_S`, `PROJECT_MAX_UPLOAD_MB` | `/data/projects`, `2`, `256`, `600`, `50` | Code project hosting |
| `EGRESS_PROXY_URL`, `PIP_INDEX_URL` | empty | Optional egress proxy for runners; package index for project builds |
| `PRINCIPAL_SIGNING_KEY` | empty | Key for signing forwarded principals (base64, at least 32 bytes) |
| `APPROVAL_WEBHOOK_URL`, `APPROVAL_WEBHOOK_SECRET` | empty | Approval notifications |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | empty | Enables span and metric export (OTLP over HTTP) |
| `OTEL_CAPTURE_CONTENT` | `false` | Record prompts, arguments and results in spans |
| `LOG_LEVEL` | `info` | Log level |

Advanced, rarely needed: `RUN_DEFAULT_MAX_TOTAL_TOKENS` and `RUN_DEFAULT_MAX_COST` (a per-run budget for agents that declare
none), `APPROVAL_SWEEP_INTERVAL_S` (default 30), `PROJECT_BUILD_TIMEOUT_S` (default 900), `COOKIE_SECURE` (set `true` behind
HTTPS) and `UV_FIND_LINKS` (where project builds find the SDK wheel; `/app/wheels` in the image).

Generate keys with `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"` (secrets)
and `python -c "import base64,os; print(base64.b64encode(os.urandom(32)).decode())"` (principal signing).

## Behind the platform

The service runs on its own. Set these variables to run it as one product of the Atliq AI platform, behind the gateway
(which strips the `/builder` prefix before it forwards, and sets `X-Forwarded-*`). With all of them empty nothing changes.

| Variable | Default | Purpose |
|---|---|---|
| `BASE_PATH` | empty | Where the service is mounted: empty, or a path such as `/builder`. Every URL the service emits carries it: HTML and redirects, the cookie `Path`, OpenAPI `servers` and the docs page, the console routes and the API and event-stream calls of the console. The service still serves its routes at their unprefixed paths. |
| `PLATFORM_SESSION_KEY` | empty | Base64 of at least 32 bytes, shared with the platform and Enterprise RAG. Set: the `atliq_session` cookie of the platform is accepted next to API keys and the console's own cookie (never in place of a bearer key). Empty: platform cookies are ignored. |
| `PLATFORM_LOGIN_URL` | empty | Where a browser without a session is sent (`303` to `<url>?next=<prefixed path>`); the console's own sign-in page then redirects there too. Empty: the console's own sign-in, as standalone. |
| `PLATFORM_URL` | empty | The platform home (`/` behind the gateway). Set: the wordmark links to it, the top bar gets the product switcher, the command palette lists both products, and the cross-product links below appear. |
| `RAG_INTERNAL_URL` | empty | Enterprise RAG as this service reaches it inside the network (`http://rag:8701`). Offered to the console as the `base_url` of a knowledge tool. |

Behind a proxy that terminates TLS also set `COOKIE_SECURE=true` and `FORWARDED_ALLOW_IPS` (read by uvicorn: the addresses
whose `X-Forwarded-Proto` and `X-Forwarded-For` it trusts; `*` is acceptable when the service is reachable only from the
gateway).

**Sign-in.** The platform signs the cookie with the SDK (`PrincipalSigner`, issuer `atliq-platform`, 12 hours). The service
verifies it (`verify_principal`) on every request: a wrong key, issuer or signature, an expired token or one without a subject
is no session. The user name of the token is the actor and its roles are the roles used for approvals (instead of
`UI_ROLES`). The console's own cookie is called `atliq_builder_session` (path `BASE_PATH`) whenever `BASE_PATH` or
`PLATFORM_SESSION_KEY` is set, so it never collides with the platform's.

**CSRF.** A state-changing request (`POST`, `PUT`, `PATCH`, `DELETE`) that is authenticated by the platform cookie must carry
a non-empty `X-Requested-By` header (the console sends one on every call) or an `Origin` whose host equals the request's
`Host` (or `X-Forwarded-Host`); otherwise `403 FORBIDDEN`. Bearer keys and the console's own cookie (same site: strict) are
not subject to it. Reads are never checked.

**One console build.** `index.html` is rewritten on every request: root-relative `src` and `href` attributes get the base
path, and `<script>window.__ATLIQ__={...}</script>` is inserted with `basePath`, `platformUrl`, `platformLoginUrl`, `ragUrl`
and `ragInternalUrl` (never a secret). The router basename, the API client and the lazily loaded chunks read it; stylesheets
use relative URLs. `make ui` is therefore the same build for both.

**Cross-product features** (need `PLATFORM_URL`):

* The knowledge tool form lists the pipelines of Enterprise RAG (`GET <platform>/rag/v1/collections`, same origin, with the
  session cookie) and fills the pipeline, the service URL (`RAG_INTERNAL_URL`) and a suggested name and secret name. If that
  call fails the form keeps its free-text fields.
* `/tools?new=knowledge&collection=<pipeline>` opens the new-tool drawer with those values (the link of the pipeline page of
  Enterprise RAG, "Use in an agent").
* A knowledge tool call in the run detail has an "Open in query log" link to
  `/rag/ui/queries?pipeline=<collection>&q=<query>`.
* Sign out goes through the platform (`POST /logout`), which clears the shared cookie.

To try it without the platform: run the service with `BASE_PATH=/builder PLATFORM_URL=/ PLATFORM_LOGIN_URL=/login
PLATFORM_SESSION_KEY=...` behind `ui/e2e/base-proxy.mjs`, which strips the prefix like the gateway and stands in for the
platform sign-in and the pipeline list (`npx playwright test e2e/base-path.spec.ts`, see `ui/playwright.config.ts`).

## Models

`config/models.yaml` maps aliases to endpoints (`provider: openai_compatible` or `mock`, `base_url`, `api_key_env`, `model`,
`temperature`, `max_tokens`, `timeout_s`, `supports_json_schema`, and an optional `fallback: [alias, ...]` list that wraps the
models in the SDK's `FallbackModel`). `${NAME}` expands from the environment. With `LLM_MODE=mock` every alias uses the SDK's
mock responder. Model failures fail the run with `LLM_UNAVAILABLE`, `LLM_RATE_LIMITED` or `LLM_TIMEOUT`.

## Restarts and recovery

On start the service re-queues every run that was `running`. The engine resumes from `runs.state`: finished tool calls are not
repeated, and an interrupted tool call runs again with the same idempotency key (the call is at-least-once: the tool must honour
the key). Runs waiting for approval are untouched. The step and tool call rows of the interrupted attempt are marked `INTERRUPTED`.
A project runner that was alive is gone with the process; its run is resumed from its stored state.

## Logs

JSON, one object per line on stdout. Access lines: `ts, level, request_id, method, path, status, duration_ms, key_name, run_id`.
Other lines carry `ts, level, logger, message`. Secret values, tool arguments and model content are never logged.

## Telemetry

With `OTEL_EXPORTER_OTLP_ENDPOINT` set the service exports spans and metrics (OTLP over HTTP, `/v1/traces` and `/v1/metrics`
under that endpoint). Spans follow the OpenTelemetry GenAI agent conventions: `invoke_agent {agent id}` per run with
`gen_ai.agent.id`, `.name`, `.version` and `gen_ai.conversation.id`; `chat {model}` with token usage; `execute_tool {tool}`;
`retrieval {collection}` under knowledge tools; and `atliq.guardrail {name}`, `atliq.approval {tool or step}` and `atliq.budget`.
A run's spans share one trace, also after a restart or an approval. `traceparent` is sent on REST tool calls, in MCP `_meta` and to
Enterprise RAG. Metrics: runs by status, run duration and cost, model and tool calls per run, tool call duration, guardrail
results, approvals by outcome and budget usage. Project runners receive the endpoint as `ATLIQ_OTEL_EXPORTER_OTLP_ENDPOINT`.

Runner telemetry is a documented limitation: the SDK runner configures no tracer, so a code project exports no spans on its
own and no project run appears in the trace of the service. A project that needs spans configures an OpenTelemetry tracer
provider itself, from that variable. Spec agents (and so their exports' behaviour in this service) are fully traced.

## Backups

Back up the Postgres database and, if you use code projects, `/data/projects`. Keep `SECRETS_KEY` (or `/data/secrets.key`) with the
database backup: stored secrets cannot be read without it. The SDK's budget usage lives in the same database
(`atliq_budget_usage`, `atliq_budget_reservations`).

## Upgrades

Images apply migrations on start. Migrations are append-only; take a backup first.
