"""A small tools server for trying AgentBuilder: the same four tools over REST and over MCP.

REST:  ``GET|POST /tools/{name}``      (arguments from the query string or the JSON body)
MCP:   ``POST /mcp``                   (Streamable HTTP, JSON-RPC: initialize, tools/list, tools/call, ping)

Tools: ``get_time``, ``add``, ``lookup_order`` (an in-memory order list) and ``issue_refund`` (appends to an
in-memory refund list; a repeated ``Idempotency-Key`` returns the original refund).

Settings (environment):
  PRINCIPAL_SIGNING_KEY    base64 key; when set, a signed ``X-Atliq-Principal`` token (REST) or
                           ``_meta["atliq/principal"]`` (MCP) is verified and recorded
  REQUIRE_PRINCIPAL_TOOLS  comma separated tool names that refuse calls without a valid principal
  ISSUE_REFUND_DELAY_S     seconds ``issue_refund`` waits before answering (to watch a restart mid-call)
  MCP_REVISIONS            protocol revisions this server accepts (default: 2026-07-28,2025-11-25)

``GET /debug/calls`` and ``GET /debug/refunds`` show what the server received; ``DELETE /debug/calls`` clears it.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
import threading
import time
from datetime import UTC, datetime
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

app = FastAPI(title="Example tools server", version="1.0.0")

ORDERS: dict[str, dict[str, Any]] = {
    "O-1001": {"order_id": "O-1001", "total": 1200, "status": "delivered"},
    "O-1042": {"order_id": "O-1042", "total": 8400, "status": "delivered"},
    "O-2002": {"order_id": "O-2002", "total": 62000, "status": "delivered"},
    "O-3003": {"order_id": "O-3003", "total": 450, "status": "shipped"},
    "O-4004": {"order_id": "O-4004", "total": 5000, "status": "delivered"},
}
REFUNDS: list[dict[str, Any]] = []
BY_KEY: dict[str, dict[str, Any]] = {}
CALLS: list[dict[str, Any]] = []
_lock = threading.Lock()

SUPPORTED_REVISIONS = [r.strip() for r in os.environ.get("MCP_REVISIONS", "2026-07-28,2025-11-25").split(",") if r.strip()]

TOOLS: dict[str, dict[str, Any]] = {
    "get_time": {
        "description": "The current time in UTC.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {"readOnlyHint": True},
    },
    "add": {
        "description": "Add two numbers.",
        "inputSchema": {
            "type": "object",
            "properties": {"a": {"type": "number"}, "b": {"type": "number"}},
            "required": ["a", "b"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    "lookup_order": {
        "description": "Look up an order by id: its total and status.",
        "inputSchema": {
            "type": "object",
            "properties": {"order_id": {"type": "string"}},
            "required": ["order_id"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    "issue_refund": {
        "description": "Refund an amount on an order. A repeated Idempotency-Key returns the original refund.",
        "inputSchema": {
            "type": "object",
            "properties": {"order_id": {"type": "string"}, "amount": {"type": "number", "exclusiveMinimum": 0}},
            "required": ["order_id", "amount"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "idempotentHint": True},
    },
}


class ToolFailure(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


# ------------------------------------------------------------------------------------------ principal


def _b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def verify_principal(token: str) -> dict[str, Any]:
    """HS256 verification with the shared key (what ``atliq.agents.verify_principal`` does)."""
    key_b64 = os.environ.get("PRINCIPAL_SIGNING_KEY", "")
    if not key_b64:
        raise ToolFailure(401, "this server has no PRINCIPAL_SIGNING_KEY")
    try:
        header_b64, body_b64, sig_b64 = token.split(".")
        expected = hmac.new(base64.b64decode(key_b64), f"{header_b64}.{body_b64}".encode(), hashlib.sha256).digest()
        if not hmac.compare_digest(expected, _b64d(sig_b64)):
            raise ToolFailure(401, "bad principal signature")
        claims = json.loads(_b64d(body_b64))
    except (ValueError, json.JSONDecodeError) as exc:
        raise ToolFailure(401, "malformed principal token") from exc
    if claims.get("iss") != "atliq" or time.time() >= float(claims.get("exp", 0)):
        raise ToolFailure(401, "principal token expired or from another issuer")
    return {"sub": claims.get("sub"), "roles": claims.get("roles", []), "claims": claims.get("claims", {}), "run_id": claims.get("run_id")}


def _required() -> set[str]:
    return {t.strip() for t in os.environ.get("REQUIRE_PRINCIPAL_TOOLS", "").split(",") if t.strip()}


# ------------------------------------------------------------------------------------------ tool logic


async def run_tool(name: str, args: dict[str, Any], idempotency_key: str | None) -> Any:
    if name == "get_time":
        return {"time": datetime.now(UTC).isoformat().replace("+00:00", "Z")}
    if name == "add":
        try:
            return {"sum": float(args["a"]) + float(args["b"])}
        except (KeyError, TypeError, ValueError) as exc:
            raise ToolFailure(400, "add needs numbers a and b") from exc
    if name == "lookup_order":
        order = ORDERS.get(str(args.get("order_id", "")))
        if order is None:
            raise ToolFailure(404, f"no order {args.get('order_id')!r}")
        return order
    if name == "issue_refund":
        delay = float(os.environ.get("ISSUE_REFUND_DELAY_S", "0") or 0)
        if delay > 0:
            await asyncio.sleep(delay)
        order_id = str(args.get("order_id", ""))
        if order_id not in ORDERS:
            raise ToolFailure(404, f"no order {order_id!r}")
        try:
            amount = float(args["amount"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ToolFailure(400, "issue_refund needs an amount") from exc
        if amount <= 0:
            raise ToolFailure(400, "the amount must be positive")
        with _lock:
            if idempotency_key and idempotency_key in BY_KEY:
                return BY_KEY[idempotency_key]
            refund = {"refund_id": f"R-{len(REFUNDS) + 1:04d}", "order_id": order_id, "amount": amount}
            REFUNDS.append(refund)
            if idempotency_key:
                BY_KEY[idempotency_key] = refund
            return refund
    raise ToolFailure(404, f"no tool {name!r}")


def _coerce(args: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in args.items():
        if isinstance(v, str):
            try:
                out[k] = int(v) if v.lstrip("-").isdigit() else float(v) if v.replace(".", "", 1).lstrip("-").isdigit() else v
                continue
            except ValueError:
                pass
        out[k] = v
    return out


def _record(protocol: str, tool: str, args: Any, headers: dict[str, str], meta: dict[str, Any] | None, principal: dict[str, Any] | None) -> None:
    keep = ("idempotency-key", "traceparent", "x-atliq-run-id", "x-atliq-step-id", "x-atliq-attempt", "x-atliq-principal", "authorization")
    with _lock:
        CALLS.append(
            {
                "protocol": protocol,
                "tool": tool,
                "args": args,
                "headers": {k: headers[k] for k in keep if k in headers},
                "meta": meta or {},
                "principal": principal,
            }
        )
        del CALLS[:-500]


# ------------------------------------------------------------------------------------------ REST


@app.api_route("/tools/{name}", methods=["GET", "POST"])
async def rest_tool(name: str, request: Request) -> JSONResponse:
    headers = {k.lower(): v for k, v in request.headers.items()}
    if request.method == "GET":
        args = _coerce(dict(request.query_params))
    else:
        try:
            body = await request.json()
        except ValueError:
            body = {}
        args = body if isinstance(body, dict) else {}
    principal = None
    try:
        token = headers.get("x-atliq-principal")
        if token:
            principal = verify_principal(token)
        elif name in _required():
            raise ToolFailure(401, "this tool needs a verified principal (X-Atliq-Principal)")
        _record("rest", name, args, headers, None, principal)
        if name not in TOOLS:
            raise ToolFailure(404, f"no tool {name!r}")
        result = await run_tool(name, args, headers.get("idempotency-key"))
    except ToolFailure as exc:
        return JSONResponse({"error": exc.message}, status_code=exc.status)
    return JSONResponse(result)


# ------------------------------------------------------------------------------------------ MCP


def _rpc_result(request_id: Any, result: Any, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": request_id, "result": result}, headers=headers)


def _rpc_error(request_id: Any, code: int, message: str) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}})


@app.post("/mcp")
async def mcp(request: Request) -> Response:
    headers = {k.lower(): v for k, v in request.headers.items()}
    try:
        message = await request.json()
    except ValueError:
        return _rpc_error(None, -32700, "parse error")
    if not isinstance(message, dict):
        return _rpc_error(None, -32600, "invalid request")
    method, request_id, params = message.get("method"), message.get("id"), message.get("params") or {}
    if request_id is None:  # a notification
        return Response(status_code=202)
    if method == "initialize":
        asked = params.get("protocolVersion")
        if asked not in SUPPORTED_REVISIONS:
            return _rpc_error(request_id, -32602, f"unsupported protocol version {asked}; supported: {', '.join(SUPPORTED_REVISIONS)}")
        return _rpc_result(
            request_id,
            {
                "protocolVersion": asked,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "example-tools", "version": "1.0.0"},
            },
            {"Mcp-Session-Id": "example-session"},
        )
    if method == "ping":
        return _rpc_result(request_id, {})
    if method == "tools/list":
        return _rpc_result(request_id, {"tools": [{"name": n, **t} for n, t in TOOLS.items()]})
    if method == "tools/call":
        name = params.get("name", "")
        args = params.get("arguments") or {}
        meta = params.get("_meta") or {}
        principal = None
        try:
            token = meta.get("atliq/principal")
            if token:
                principal = verify_principal(token)
            elif name in _required():
                raise ToolFailure(401, "this tool needs a verified principal (_meta atliq/principal)")
            _record("mcp", name, args, headers, meta, principal)
            if name not in TOOLS:
                return _rpc_error(request_id, -32602, f"unknown tool {name}")
            key = meta.get("atliq/idempotency-key") or headers.get("idempotency-key")
            result = await run_tool(name, args, key)
        except ToolFailure as exc:
            return _rpc_result(request_id, {"content": [{"type": "text", "text": exc.message}], "isError": True})
        return _rpc_result(request_id, {"content": [{"type": "text", "text": json.dumps(result)}], "structuredContent": result, "isError": False})
    return _rpc_error(request_id, -32601, f"method not found: {method}")


# ------------------------------------------------------------------------------------------ inspection


@app.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/debug/calls")
async def debug_calls() -> list[dict[str, Any]]:
    with _lock:
        return list(CALLS)


@app.delete("/debug/calls", status_code=204)
async def clear_calls() -> Response:
    with _lock:
        CALLS.clear()
    return Response(status_code=204)


@app.get("/debug/refunds")
async def debug_refunds() -> list[dict[str, Any]]:
    with _lock:
        return list(REFUNDS)
