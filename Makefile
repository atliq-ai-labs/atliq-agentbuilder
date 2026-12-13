.PHONY: up up-examples down logs test lint e2e e2e-base openapi dev db ui ui-kit ui-dev ui-mock

up:          ; docker compose up -d --build
up-examples: ; docker compose --profile examples up -d --build
down:        ; docker compose --profile examples down
logs:        ; docker compose logs -f --tail=100
test:        ; uv run pytest -q && cd ui && npm test --silent
lint:        ; uv run ruff check . && uv run mypy src && cd ui && npm run lint
e2e:         ; cd ui && npx playwright test
# The same run below /builder behind a path-stripping proxy (start the service with BASE_PATH=/builder first, see docs/operations.md).
e2e-base:    ; cd ui && E2E_BASE_PATH=/builder E2E_BASE_URL=http://localhost:8710/builder npx playwright test e2e/base-path.spec.ts
openapi:     ; uv run python -m atliq_agentbuilder.main --dump-openapi > openapi/openapi.json

# Local development: a database on port 5434 (compose), migrations, then the API with the selector event loop
# (psycopg's async mode needs it on Windows).
db:          ; docker compose up -d postgres
dev:         ; uv run alembic upgrade head && uv run python -m atliq_agentbuilder.main

# Build the console and copy it where the API serves it (the Dockerfile does the same in its first stage).
ui:          ; cd ui && npm ci && npm run build && node -e "const fs=require('fs');fs.rmSync('../src/atliq_agentbuilder/static',{recursive:true,force:true});fs.cpSync('dist','../src/atliq_agentbuilder/static',{recursive:true})"

# Refresh the vendored design system (vendor/atliq-ui.tgz) from ../atliq-ui and update the lock file.
ui-kit:      ; cd ui && node scripts/refresh-kit.mjs

# Console development: against the running backend (proxy to :8702) or against the in-memory mock API.
ui-dev:      ; cd ui && npm run dev
ui-mock:     ; cd ui && npm run dev:mock
