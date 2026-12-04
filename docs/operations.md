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
