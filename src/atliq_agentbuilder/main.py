"""The FastAPI application.

Run it with ``uvicorn atliq_agentbuilder.main:app`` (on Windows add ``--loop atliq_agentbuilder.main:loop_factory``:
psycopg's async mode needs the selector event loop) or ``python -m atliq_agentbuilder.main``.
``python -m atliq_agentbuilder.main --dump-openapi`` prints the OpenAPI document.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import re
import sys
import time
from collections.abc import AsyncIterator, MutableMapping
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response
from sqlalchemy import exc as sa_exc
from starlette.datastructures import MutableHeaders
from starlette.exceptions import HTTPException as StarletteHTTPException

from atliq_agentbuilder import __version__
from atliq_agentbuilder.api import agents, approvals, conversations, projects, runs, system, tools
from atliq_agentbuilder.config import Settings
from atliq_agentbuilder.core.errors import ApiError, ErrorBody, ErrorResponse
from atliq_agentbuilder.core.ids import new_id
from atliq_agentbuilder.db.session import use_selector_loop_on_windows
from atliq_agentbuilder.platform.context import AppContext
from atliq_agentbuilder.telemetry.logging import ACCESS_FIELDS, access_log, configure_logging, request_id_var

STATIC_DIR = Path(__file__).resolve().parent / "static"
API_PREFIXES = ("v1/", "auth/", "health", "docs", "openapi.json", "redoc")
_RUN_PATH = re.compile(r"^/v1/runs/(run_[0-9A-Z]+)")

use_selector_loop_on_windows()


def loop_factory() -> asyncio.AbstractEventLoop:
    """An event loop psycopg can use on every platform (``uvicorn --loop atliq_agentbuilder.main:loop_factory``)."""
    return asyncio.SelectorEventLoop()


class RequestContextMiddleware:
    """Request ids, ``X-Request-Id`` and one JSON access log line per request (works with streaming responses)."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: MutableMapping[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        request_id = new_id("req")
        state: dict[str, Any] = scope.setdefault("state", {})
        state["request_id"] = request_id
        token = request_id_var.set(request_id)
        started = time.perf_counter()
        status = 500

        async def send_wrapper(message: MutableMapping[str, Any]) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = int(message["status"])
                MutableHeaders(scope=message)["X-Request-Id"] = request_id
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            path = scope.get("path", "")
            match = _RUN_PATH.match(path)
            record = {
                "request_id": request_id,
                "method": scope.get("method"),
                "path": path,
                "status": status,
                "duration_ms": round((time.perf_counter() - started) * 1000, 1),
                "key_name": state.get("key_name"),
                "run_id": state.get("run_id") or (match.group(1) if match else None),
            }
            access_log.info("%s %s %s", record["method"], path, status, extra={"access": True, **record})
            request_id_var.reset(token)


def _error_response(
    request: Request,
    status: int,
    code: str,
    message: str,
    details: Any = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    rid = (request.scope.get("state") or {}).get("request_id")
    body = ErrorResponse(error=ErrorBody(code=code, message=message, request_id=rid, details=details))
    return JSONResponse(body.model_dump(), status_code=status, headers=headers)


def _validation_details(exc: RequestValidationError) -> list[dict[str, str]]:
    out = []
    for err in exc.errors():
        loc = [str(p) for p in err["loc"] if p != "body"]
        out.append({"path": ".".join(loc) or "<body>", "message": str(err["msg"])})
    return out


def create_app(
    settings: Settings | None = None,
    *,
    span_exporter: Any | None = None,
    metric_reader: Any | None = None,
    start_workers: bool = True,
) -> FastAPI:
    cfg = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        configure_logging(cfg.log_level)
        ctx = AppContext(cfg, span_exporter=span_exporter, metric_reader=metric_reader)
        app.state.ctx = ctx
        await ctx.start(workers=start_workers)
        try:
            yield
        finally:
            await ctx.stop()

    app = FastAPI(
        title="Atliq AgentBuilder API",
        version=__version__,
        description=(
            "Define, run and supervise agents that call tools, follow multi-step workflows and pause for human approval. "
            "Authenticate with `Authorization: Bearer <api key>`; the console uses a session cookie (`POST /auth/login`). "
            "Lists return `{data, next_cursor}`; errors return `{error: {code, message, request_id, details}}`.\n\n"
            "**Known limitations** (see `docs/known-limitations.md`): no SOAP tool type; runs start from the API or a conversation only "
            "(no schedule, webhook, queue or event triggers); saving an agent publishes it at once (no evaluation gate, staging or review); "
            "approver identities come from API keys and one console account (no SSO or groups); code projects run as restricted subprocesses "
            "(not a hardened sandbox; the egress allowlist is advisory unless an egress proxy is configured); no evaluation runs or datasets "
            "in the console; single node; secrets are encrypted with one key from the environment; no egress controls for the REST and MCP "
            "calls of spec agents."
        ),
        lifespan=lifespan,
        redoc_url=None,
    )
    app.state.settings = cfg
    app.add_middleware(RequestContextMiddleware)

    @app.exception_handler(ApiError)
    async def api_error(request: Request, exc: ApiError) -> JSONResponse:
        return _error_response(request, exc.status, exc.code, exc.message, exc.details, exc.headers)

    @app.exception_handler(RequestValidationError)
    async def request_validation(request: Request, exc: RequestValidationError) -> JSONResponse:
        details = _validation_details(exc)
        first = details[0] if details else {"path": "", "message": "invalid request"}
        return _error_response(
            request,
            422,
            "VALIDATION_ERROR",
            f"{first['path']}: {first['message']}" if first["path"] else first["message"],
            details,
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        codes = {
            400: "BAD_REQUEST",
            401: "UNAUTHORIZED",
            403: "FORBIDDEN",
            404: "NOT_FOUND",
            405: "METHOD_NOT_ALLOWED",
            413: "PAYLOAD_TOO_LARGE",
            429: "RATE_LIMITED",
        }
        return _error_response(
            request,
            exc.status_code,
            codes.get(exc.status_code, "HTTP_ERROR"),
            str(exc.detail),
            headers=dict(exc.headers or {}),
        )

    @app.exception_handler(sa_exc.OperationalError)
    @app.exception_handler(sa_exc.InterfaceError)
    @app.exception_handler(sa_exc.TimeoutError)
    async def database_unavailable(request: Request, exc: Exception) -> JSONResponse:
        logging.getLogger("atliq.api").warning("database unavailable: %s", type(exc).__name__)
        return _error_response(request, 503, "DATABASE_UNAVAILABLE", "The database is not reachable")

    @app.exception_handler(Exception)
    async def unexpected(request: Request, exc: Exception) -> JSONResponse:
        logging.getLogger("atliq.api").exception("unhandled error")
        return _error_response(request, 500, "INTERNAL_ERROR", "Something went wrong on the server")

    for module in (system, agents, runs, approvals, tools, conversations, projects):
        app.include_router(module.router)
    app.include_router(tools.secrets_router)

    @app.get("/{full_path:path}", include_in_schema=False)
    async def console(full_path: str, request: Request) -> Response:
        """The console (a single-page app): files of the static build, else ``index.html``."""
        if full_path.startswith(API_PREFIXES):
            return _error_response(request, 404, "NOT_FOUND", f"No route {request.url.path}")
        target = (STATIC_DIR / full_path).resolve()
        if full_path and target.is_file() and STATIC_DIR.resolve() in target.parents:
            return FileResponse(target)
        index = STATIC_DIR / "index.html"
        if index.is_file():
            return FileResponse(index, media_type="text/html")
        return Response("The console is not built. API reference: /docs", media_type="text/plain")

    return app


app = create_app()


def dump_openapi(settings: Settings | None = None) -> str:
    doc = create_app(settings or Settings(), start_workers=False).openapi()
    return json.dumps(doc, indent=2, ensure_ascii=False) + "\n"


def serve(host: str = "0.0.0.0", port: int = 8702) -> None:
    import uvicorn

    config = uvicorn.Config(
        create_app(), host=host, port=port, log_config=None, loop="atliq_agentbuilder.main:loop_factory"
    )
    server = uvicorn.Server(config)
    with asyncio.Runner(loop_factory=loop_factory) as runner:
        runner.run(server.serve())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="atliq_agentbuilder.main", description="Atliq AgentBuilder")
    parser.add_argument("--dump-openapi", action="store_true", help="print the OpenAPI document and exit")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8702)
    args = parser.parse_args(argv)
    if args.dump_openapi:
        sys.stdout.buffer.write(dump_openapi().encode("utf-8"))
        sys.stdout.flush()
        return 0
    serve(args.host, args.port)
    return 0


_ = ACCESS_FIELDS

if __name__ == "__main__":
    raise SystemExit(main())
