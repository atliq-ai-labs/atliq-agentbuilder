# Contributing

Thanks for helping. This is a short guide to getting a change merged.

## Set up

```bash
uv sync                  # Python 3.12 environment from uv.lock (the SDK comes from wheels/)
make db                  # Postgres on :5434 for running the service
cd ui && npm ci          # the console
```

Tests that need Postgres start a `postgres:16` container with Testcontainers. Without Docker, point them at any server:
`ATLIQ_AB_TEST_DATABASE_URL=postgresql://user:pass@host:5432/postgres uv run pytest`. They create and drop their own
databases.

## Before you push

```bash
make lint                # ruff, mypy, the console's lint
uv run pytest -q         # unit, API, integration and golden export tests
make openapi             # when the API changed; CI fails if openapi/openapi.json is stale
cd ui && npm test
```

Golden tests build virtual environments with `uv`; they need a package index (or uv's cache) the first time.

## Conventions

- **The runtime is the SDK.** Do not reimplement engine behaviour (spec semantics, the run loop, guardrails, budgets,
  approval rules, retries). If the SDK is missing something, write down what, and work around it in a small, named place.
- **Every endpoint is in the OpenAPI document** (response models, error responses) and has a test.
- **Logs are JSON**; never log secret values, tool arguments or model content.
- Dependencies are pinned to exact versions in `pyproject.toml` and locked in `uv.lock`. A new dependency needs a reason.
- Schema changes are Alembic migrations, never edits to `0001_initial`.
- Examples use made-up businesses and nothing that identifies a real customer. `tests/unit/test_repo_hygiene.py` checks the wording.
- Commit messages say what changed and why, in the imperative.

## Reporting a problem

Include the run id (`run_...`), the version of the service (`GET /v1/version`) and what you expected. Never paste keys or
secrets.
