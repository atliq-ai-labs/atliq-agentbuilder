# Atliq AgentBuilder

Define agents that call tools, follow multi-step workflows and pause for human approval. Run them durably, supervise
what they did, and take them to git as a complete code project when you outgrow the console.

AgentBuilder is the hosting layer around the [Atliq SDK](docs/overview.md): the engine that runs an agent is the SDK, and
what you edit, export and deploy is the SDK's spec and project format. One container and one Postgres database run it,
small enough for a laptop.

- **Agents as documents.** A workflow of typed steps (`llm`, `agent`, `tool`, `branch`, `approval`, `end`) saved as
  versions. Edit it as YAML, on the visual canvas, or through the API.
- **Durable runs.** State is checkpointed after every model turn, tool call and step. A restart loses nothing; a tool
  call that was in flight runs again with the same idempotency key.
- **Approvals with teeth.** Policies decide when a human is needed, from which roles, how many people, and whether the
  requester may approve their own request.
- **Guardrails and budgets.** Prompt-injection, PII and secret checks on inputs, outputs and tool traffic; token, cost,
  call and time limits per run and per window.
- **Code projects.** Upload an SDK Python project; it is built from its lock file and run in a restricted subprocess.
- **Export.** Download any spec agent as a repository that behaves the same, with tests.
- **Observability.** OpenTelemetry spans (GenAI agent conventions), JSON logs and a stored history of every step.

## Quickstart (five minutes)

You need Docker with Compose. Everything runs offline: the model is a mock until you point it at a real endpoint.

```bash
cp .env.example .env
make up-examples          # AgentBuilder (:8702), Postgres, and an example tools server (:8810)
./examples/seed.sh        # registers the tools and the three example agents
```

1. **Create the agent.** `seed.sh` already created `approval-demo` from `examples/agents/approval-demo.yaml`. To do it by
   hand: `curl -X POST localhost:8702/v1/agents -H "Authorization: Bearer ab-dev-key-0001" -H "Content-Type: application/yaml" --data-binary @examples/agents/approval-demo.yaml`.
2. **Run it.** The order `O-1042` totals 8400, above the limit of 5000, so the refund waits for a finance lead:
   ```bash
   curl -X POST localhost:8702/v1/agents/approval-demo/runs -H "Authorization: Bearer ab-dev-key-0001" \
     -H "Content-Type: application/json" \
     -d '{"input": {"order_id": "O-1042", "message": "I want a refund"}, "principal": {"id": "care-1", "roles": ["care"]}, "wait": 10}'
   ```
   The run is `waiting_approval`.
3. **Approve it in the console.** Open <http://localhost:8702>, sign in as `admin` / `admin` (the account has the role
   `finance_lead`), open **Approvals**, check the evidence and policy outcome, and press **Approve**. The run finishes and
   the refund appears in `GET localhost:8810/debug/refunds`.
4. **Export it.** In the editor press **Export**, or `curl -X POST localhost:8702/v1/agents/approval-demo/export -H "Authorization: Bearer ab-dev-key-0001" -o approval-demo.zip`.
   Unzip it: `spec/agent.yaml`, `tools.py`, `guardrails.py`, `policies.py`, `budgets.py`, tests, a Dockerfile and CI.
5. **Deploy the exported project back.** From the unzipped directory, run `make test`, then `atliq deploy . --wait`
   (needs `atliq-sdk[cli]`) or upload the zip with `POST /v1/projects`. Its agent appears next to the others and runs in a
   restricted subprocess. The exported project is named after the agent: on the instance it came from, upload it under
   another name (`name=` of `POST /v1/projects`, or `--name` of `atliq deploy`) or it answers 409 `AGENT_EXISTS`. The code project `examples/projects/refund-helper` is the same agent written by hand.

More calls are in [`examples/curl.md`](examples/curl.md); the interactive API reference is at <http://localhost:8702/docs>.

## Run it from source

```bash
uv sync
make db                                   # Postgres on localhost:5434
export DATABASE_URL=postgresql+psycopg://agentbuilder:agentbuilder@localhost:5434/agentbuilder
make dev                                  # migrations, then the API on :8702 (selector event loop on Windows)
uv run pytest                             # tests (a Postgres is started with Testcontainers, or set ATLIQ_AB_TEST_DATABASE_URL)
make lint                                 # ruff, mypy and the console's lint
make openapi                              # rewrite openapi/openapi.json
make ui                                   # build the console into src/atliq_agentbuilder/static
```

Python 3.12 and [uv](https://docs.astral.sh/uv/). The SDK is vendored as a wheel in `wheels/` and pinned in `uv.lock`.

## Layout

```text
src/atliq_agentbuilder/   api/ core/ db/ platform/ projects/ export/ telemetry/   main.py config.py
ui/                       the console (React, Vite)       migrations/   Alembic        config/   model aliases and prices
docs/                     product documentation           examples/     agents, a code project, a tools server
openapi/openapi.json      the generated API description   tests/        unit, api, integration, golden export
```

## Documentation

| | |
|---|---|
| [Overview](docs/overview.md) | What the product is and how the pieces fit |
| [Concepts](docs/concepts.md) | Agents, versions, runs, approvals, principals, budgets |
| [Workflow reference](docs/workflow-reference.md) | The agent document, step types, templates, policies |
| [Code projects](docs/projects.md) | Manifest, build, runner, limits |
| [API](docs/api.md) | Authentication, conventions, events, the console session |
| [Operations](docs/operations.md) | Configuration, logs, telemetry, backups |
| [Known limitations](docs/known-limitations.md) | What the product deliberately does not do |

See [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
