"""Where the service lives: the base path it is mounted at, and every URL it emits.

Behind the platform gateway the service is reachable at ``/builder`` (the gateway strips the prefix before it
forwards), so every absolute path the service writes into a page, a redirect or a cookie goes through
``with_base``. Standalone the base path is empty and nothing changes.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote, urlsplit

from atliq_agentbuilder import __version__

_BASE = re.compile(r"^/[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*$")


class PathError(ValueError):
    """A configured path or URL is not acceptable."""


def normalize_base_path(raw: str) -> str:
    """``""`` and ``/`` mean standalone; ``builder`` and ``/builder/`` both become ``/builder``."""
    value = raw.strip()
    if value in ("", "/"):
        return ""
    if value.startswith("//"):
        raise PathError("BASE_PATH must not start with '//'")
    value = "/" + value.strip("/")
    if not _BASE.match(value) or ".." in value.split("/"):
        raise PathError("BASE_PATH must look like /builder (letters, digits, '.', '_', '~', '-' and '/')")
    return value


def with_base(base: str, path: str) -> str:
    """Prefix an absolute path of the service (``/v1/runs``) with the base path."""
    if not path.startswith("/"):
        raise ValueError("with_base takes an absolute path")
    return f"{base}{path}" if path != "/" else (base + "/")


def same_origin_path(value: str | None, fallback: str = "/") -> str:
    """A ``next`` parameter is followed only when it is a path of this origin: one leading slash, no scheme,
    no host, no backslash or control characters."""
    if not value or not value.startswith("/") or value.startswith("//") or "\\" in value:
        return fallback
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        return fallback
    parts = urlsplit(value)
    if parts.scheme or parts.netloc:
        return fallback
    return value


def login_redirect(login_url: str, target: str) -> str:
    """``<login url>?next=<target>`` for a platform login URL (a path or an absolute URL)."""
    target = same_origin_path(target)
    sep = "&" if "?" in login_url else "?"
    return f"{login_url}{sep}next={quote(target, safe='')}"


def check_url_setting(name: str, value: str) -> str:
    """A URL setting is empty, an absolute path or an http(s) URL."""
    value = value.strip()
    if not value:
        return ""
    if value.startswith("/") and not value.startswith("//") and "\\" not in value:
        return value
    parts = urlsplit(value)
    if parts.scheme in ("http", "https") and parts.netloc:
        return value
    raise PathError(f"{name} must be a path starting with '/' or an http(s) URL")


def browser_config(settings: Any) -> dict[str, Any]:
    """What the console reads from ``window.__ATLIQ__`` (injected into ``index.html`` on every request)."""
    return {
        "product": "agentbuilder",
        "version": __version__,
        "basePath": settings.base_path,
        "platformUrl": settings.platform_url,
        "platformLoginUrl": settings.platform_login_url,
        "ragUrl": settings.rag_url,
        "ragInternalUrl": settings.rag_internal_url,
    }
