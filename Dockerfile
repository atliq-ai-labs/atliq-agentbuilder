FROM node:20-alpine AS ui
WORKDIR /ui
# the design system package is vendored (ui/package.json refers to ../vendor/atliq-ui.tgz)
COPY vendor /vendor
COPY ui/package*.json ./
RUN npm ci
COPY ui ./
# the About page renders the known limitations from ../docs
COPY docs/known-limitations.md /docs/known-limitations.md
RUN npm run build

FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY pyproject.toml uv.lock alembic.ini ./
COPY wheels ./wheels
# The project itself is used from /app/src (PYTHONPATH), so only its dependencies are installed here.
RUN pip install --no-cache-dir uv && uv sync --frozen --no-dev --no-install-project
COPY src ./src
COPY migrations ./migrations
COPY config ./config
COPY --from=ui /ui/dist ./src/atliq_agentbuilder/static
RUN mkdir -p /data/projects
# UV_FIND_LINKS lets project builds resolve atliq-sdk from the bundled wheel without network access.
ENV PYTHONPATH=/app/src UV_FIND_LINKS=/app/wheels UV_NO_SYNC=1 PYTHONUNBUFFERED=1
EXPOSE 8702
CMD ["sh", "-c", "uv run alembic upgrade head && uv run uvicorn atliq_agentbuilder.main:app --host 0.0.0.0 --port 8702"]
