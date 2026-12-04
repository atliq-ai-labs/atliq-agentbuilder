"""Cursor pagination: ``limit`` (default 50, maximum 200) and an opaque ``cursor``; lists return
``{"data": [...], "next_cursor": ...}``."""

from __future__ import annotations

import base64
import json
from datetime import datetime
from typing import Annotated, Any

from fastapi import Query
from pydantic import BaseModel

from atliq_agentbuilder.core.errors import ApiError, validation

DEFAULT_LIMIT = 50
MAX_LIMIT = 200

LimitParam = Annotated[int, Query(ge=1, le=MAX_LIMIT, description="Page size (default 50, maximum 200).")]
CursorParam = Annotated[str | None, Query(description="The `next_cursor` of the previous page.")]


class Page[T](BaseModel):
    data: list[T]
    next_cursor: str | None = None


def encode_cursor(payload: dict[str, Any]) -> str:
    return base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode()).decode().rstrip("=")


def _bad_cursor() -> ApiError:
    return validation("The cursor is not valid", [{"path": "cursor", "message": "unknown cursor"}])


def decode_cursor(
    cursor: str | None, *, text: tuple[str, ...] = (), times: tuple[str, ...] = ()
) -> dict[str, Any] | None:
    """The payload of ``cursor``. ``text`` names keys that must be strings and ``times`` keys that must be ISO
    timestamps (returned as datetimes); a cursor of any other shape is refused like a garbled one."""
    if not cursor:
        return None
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        value = json.loads(raw)
    except (ValueError, json.JSONDecodeError) as exc:
        raise _bad_cursor() from exc
    if not isinstance(value, dict):
        raise _bad_cursor()
    for key in text:
        if not isinstance(value.get(key), str):
            raise _bad_cursor()
    for key in times:
        try:
            value[key] = datetime.fromisoformat(value[key])
        except (KeyError, TypeError, ValueError) as exc:
            raise _bad_cursor() from exc
    return value
