"""The error envelope ``{"error": {"code", "message", "request_id", "details"}}`` and the API exceptions."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


class ErrorBody(BaseModel):
    code: str = Field(examples=["AGENT_NOT_FOUND"])
    message: str
    request_id: str | None = None
    details: Any = None


class ErrorResponse(BaseModel):
    """Every non-2xx response has this shape."""

    error: ErrorBody


class ApiError(Exception):
    """An error with an HTTP status and a stable upper snake case code."""

    def __init__(
        self, status: int, code: str, message: str, details: Any = None, headers: dict[str, str] | None = None
    ):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details
        self.headers = headers or {}


def bad_request(code: str, message: str, details: Any = None) -> ApiError:
    return ApiError(400, code, message, details)


def unauthorized(message: str = "Missing or invalid credentials") -> ApiError:
    return ApiError(401, "UNAUTHORIZED", message, headers={"WWW-Authenticate": "Bearer"})


def forbidden(message: str, code: str = "FORBIDDEN", details: Any = None) -> ApiError:
    return ApiError(403, code, message, details)


def not_found(code: str, message: str) -> ApiError:
    return ApiError(404, code, message)


def conflict(code: str, message: str, details: Any = None) -> ApiError:
    return ApiError(409, code, message, details)


def too_large(message: str, code: str = "PAYLOAD_TOO_LARGE") -> ApiError:
    return ApiError(413, code, message)


def validation(
    message: str, details: list[dict[str, str]] | None = None, code: str = "VALIDATION_ERROR"
) -> ApiError:
    return ApiError(422, code, message, details or [])


def bad_gateway(code: str, message: str, details: Any = None) -> ApiError:
    return ApiError(502, code, message, details)


# Run error codes for model failures (section 7.5) and the HTTP status they map to when raised synchronously.
LLM_ERROR_STATUS = {"LLM_UNAVAILABLE": 502, "LLM_RATE_LIMITED": 429, "LLM_TIMEOUT": 502}


def llm_error_code(status: int | None, message: str = "") -> str:
    """Map a model failure to ``LLM_RATE_LIMITED``, ``LLM_TIMEOUT`` or ``LLM_UNAVAILABLE``."""
    if status == 429:
        return "LLM_RATE_LIMITED"
    if status == 408 or "timed out" in message.lower() or "timeout" in message.lower():
        return "LLM_TIMEOUT"
    return "LLM_UNAVAILABLE"
