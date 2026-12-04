"""JSON logs: one object per line on stdout."""

from __future__ import annotations

import contextvars
import json
import logging
import sys
from datetime import UTC, datetime
from typing import Any

request_id_var: contextvars.ContextVar[str | None] = contextvars.ContextVar("request_id", default=None)
run_id_var: contextvars.ContextVar[str | None] = contextvars.ContextVar("run_id", default=None)

#: Fields of an access log line (section 2.6). Other records carry ``ts``, ``level``, ``logger`` and ``message``.
ACCESS_FIELDS = ("request_id", "method", "path", "status", "duration_ms", "key_name", "run_id")
_RESERVED = set(logging.LogRecord("x", 0, "x", 0, "", (), None).__dict__) | {"message", "asctime", "taskName"}


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        out: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, tz=UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
            "level": record.levelname.lower(),
        }
        if getattr(record, "access", False):
            for name in ACCESS_FIELDS:
                out[name] = getattr(record, name, None)
        else:
            out["logger"] = record.name
            out["message"] = record.getMessage()
            rid = request_id_var.get()
            if rid:
                out["request_id"] = rid
            run = run_id_var.get()
            if run:
                out["run_id"] = run
            for key, value in record.__dict__.items():
                if key not in _RESERVED and key not in out and key != "access":
                    out[key] = value
        if record.exc_info:
            out["exc"] = self.formatException(record.exc_info)
        return json.dumps(out, default=str, ensure_ascii=False)


class _StdoutHandler(logging.StreamHandler):
    """Writes to whatever ``sys.stdout`` is when a record is emitted (so output capture keeps working)."""

    def __init__(self) -> None:
        super().__init__()

    @property
    def stream(self) -> Any:
        return sys.stdout

    @stream.setter
    def stream(self, value: Any) -> None:
        return None


def configure_logging(level: str = "info", stream: Any | None = None) -> None:
    """Route every logger (including uvicorn's) through the JSON formatter."""
    handler: logging.Handler = logging.StreamHandler(stream) if stream is not None else _StdoutHandler()
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(getattr(logging, level.upper(), logging.INFO))
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        lg = logging.getLogger(name)
        lg.handlers[:] = []
        lg.propagate = True
    logging.getLogger("uvicorn.access").disabled = True  # the middleware writes the access log
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
    logging.getLogger("psycopg.pool").setLevel(logging.WARNING)


access_log = logging.getLogger("atliq.access")
