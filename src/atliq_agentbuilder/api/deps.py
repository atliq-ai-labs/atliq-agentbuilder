"""Shared dependencies and OpenAPI helpers for the routers."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import Depends, Request

from atliq_agentbuilder.core.errors import ErrorResponse
from atliq_agentbuilder.platform.context import AppContext


def get_ctx(request: Request) -> AppContext:
    ctx: AppContext = request.app.state.ctx
    return ctx


CtxDep = Annotated[AppContext, Depends(get_ctx)]


def error_responses(*statuses: int) -> dict[int | str, dict[str, Any]]:
    """The error envelope as the documented response of the given statuses."""
    names = {
        400: "Bad request",
        401: "Missing or invalid credentials",
        403: "Not allowed",
        404: "Not found",
        409: "Conflict",
        413: "Too large",
        422: "Validation failed",
        429: "Rate limited",
        502: "Upstream failure",
        503: "Unavailable",
    }
    return {s: {"model": ErrorResponse, "description": names.get(s, "Error")} for s in statuses}


DOCUMENT_BODY: dict[str, Any] = {
    "requestBody": {
        "required": True,
        "description": "An agent spec document (`apiVersion: atliq.agentbuilder/v1`, `kind: Agent`).",
        "content": {
            "application/json": {"schema": {"type": "object", "additionalProperties": True}},
            "application/yaml": {"schema": {"type": "string"}},
        },
    }
}
