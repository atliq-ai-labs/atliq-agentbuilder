# Code projects

A code project is an SDK Python project that exposes an agent. The platform builds it, runs it in a restricted
subprocess per run, and shows its runs, approvals and traces like those of any other agent. Use one when the workflow needs
Python (custom guardrails, connectors, your own tools) that a spec cannot express.

```text
refund-helper/
  atliq.toml                  manifest
  requirements.lock           fully pinned, hashed (for example `uv pip compile --generate-hashes`)
  pyproject.toml
  src/refund_helper/agent.py  builds an Agent or Workflow and exposes it as `agent`
  tests/ ...
```

`examples/projects/refund-helper` is the code project twin of the `approval-demo` agent.

## The manifest

```toml
[project]
kind = "agent"
name = "refund-helper"                       # slug; also the agent id
entrypoint = "refund_helper.agent:agent"     # an Agent, a Workflow, or anything with a run() method

[sdk]
version = "1.0"

[runtime]
python = ">=3.10"
memory_mb = 256
timeout_s = 120                              # wall-clock limit of one run; the platform applies min(timeout_s, PROJECT_TIMEOUT_S)
egress = ["tools:8810"]                      # host:port pairs the project may call (see Egress)
env = ["TOOLS_URL"]                          # variables injected from the secrets store, by name
```

## Upload and build

`POST /v1/projects` (multipart `archive`, optional `name`; or `atliq deploy`). The service rejects archives without
`atliq.toml` or `requirements.lock` (422), with path traversal or links (422 `UNSAFE_ARCHIVE`) or over
`PROJECT_MAX_UPLOAD_MB` (413). It stores the archive and its SHA-256 under `PROJECTS_DIR/<project>/<version>/` and queues
a build that:

1. unpacks the archive,
2. creates a virtual environment with `uv venv`,
3. installs the lock file with `uv pip sync` (the bundled SDK wheel comes from `UV_FIND_LINKS`, other packages from
   `PIP_INDEX_URL` or the default index; the project's own `uv` configuration is ignored and source distributions are not
   built, so the lock file should name wheels),
4. performs a dry import of the entrypoint in the new environment.

The build log is stored on the version and grows while the build runs (`GET /v1/projects/{id}/versions/{n}`). The status
goes `queued`, `building`, then `ready` or `failed` (with `error`). A `ready` version becomes the project's live version and
creates or updates the agent `id = name` with `source = project`. `POST /v1/projects/{id}/rollback {version}` makes an
earlier `ready` version live.

Spec-only operations (`PUT`, `validate`, export, the visual editor) answer 409 `NOT_A_SPEC_AGENT` for project agents.

## Running

For each run (or resume) the supervisor starts `python -m atliq.runner --manifest atliq.toml --memory-mb N --cpu-seconds N`
in the live version's environment and exchanges newline-delimited JSON over its stdin and stdout (the SDK runner protocol).

- **Concurrency.** At most `PROJECT_WORKERS` runners run at once; further runs wait in the queue.
- **Environment.** Scrubbed to the variables named in `[runtime] env`, resolved from the secrets store (a secret named
  `crm_token` or `CRM_TOKEN` satisfies `CRM_TOKEN`; a missing one is noted in the run log), plus `ATLIQ_RUN_ID`,
  `ATLIQ_AGENT`, `ATLIQ_MODEL_BASE_URL` and `ATLIQ_MODEL_API_KEY` (from `config/models.yaml`; empty in mock mode, so a project
  can fall back to the SDK's mock model), `ATLIQ_OTEL_EXPORTER_OTLP_ENDPOINT` when telemetry is configured, and
  `HTTP_PROXY` / `HTTPS_PROXY` when `EGRESS_PROXY_URL` is set.
- **Limits.** Memory and CPU through the runner's `setrlimit` flags (not available on Windows: the runner logs that the
  limit was not applied). The wall-clock limit `min(manifest timeout_s, PROJECT_TIMEOUT_S)` is enforced by killing the
  process; the run fails with `RUN_TIMEOUT`.
- **State.** The platform stores the runner's `checkpoint` and `paused` states in `runs.state` and creates approvals from the
  `paused` message. After the decisions it starts a new runner with the stored `state` and the `decisions`.
- **Failures.** A runner that dies is not restarted: the run fails with `RUNNER_EXITED` (exit code and the end of stderr in
  `error.details`). `POST /v1/runs/{id}/resume` starts a new runner from the last stored state.
- **Events and logs.** `event` messages go to `run_events`, the steps, tool calls and event stream; `log` messages and the
  process's stderr go to the run log (`GET /v1/runs/{id}/logs`).

## Egress

The manifest's `egress` list is advisory. It is enforced only when `EGRESS_PROXY_URL` points at a proxy that applies the
allowlist the platform sends it. Before a runner starts, the platform calls
`PUT {EGRESS_PROXY_URL}/atliq/runs/{run_id}` with the header `X-Atliq-Egress-Allow: host:port,host:port`, and sets the
runner's `HTTP_PROXY` and `HTTPS_PROXY`. Without a proxy the list is recorded and shown but not enforced.

Process limits and a scrubbed environment are not a hardened sandbox; see [known limitations](known-limitations.md).

## Test locally

```bash
atliq run refund_helper.agent:agent --input '{"order_id": "O-1001", "message": "refund"}'   # needs atliq-sdk[cli]
uv run pytest
```
