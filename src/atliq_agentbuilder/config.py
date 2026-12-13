"""Service settings, read from the environment (Appendix A of the operations guide)."""

from __future__ import annotations

import base64
import binascii
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

from atliq_agentbuilder import __version__
from atliq_agentbuilder.core.paths import PathError, check_url_setting, normalize_base_path

REPO_ROOT = Path(__file__).resolve().parents[2]
_KEY_NAME = re.compile(r"^[A-Za-z0-9_.-]+$")


class ConfigError(ValueError):
    """The environment holds an invalid value."""


@dataclass(frozen=True)
class ApiKey:
    name: str
    key: str
    roles: tuple[str, ...] = ()

    def __repr__(self) -> str:  # never show the key
        return f"ApiKey(name={self.name!r}, roles={self.roles!r})"


def parse_api_keys(raw: str) -> tuple[ApiKey, ...]:
    """``name:key[:role1|role2]`` entries separated by commas."""
    keys: list[ApiKey] = []
    for entry in (e.strip() for e in raw.split(",")):
        if not entry:
            continue
        parts = entry.split(":", 2)
        if len(parts) < 2 or not parts[0] or not parts[1]:
            raise ConfigError("API_KEYS entries look like name:key[:role1|role2]")
        if not _KEY_NAME.match(parts[0]):
            raise ConfigError(f"API key name {parts[0]!r} may contain letters, digits, '_', '.' and '-' only")
        roles = tuple(r for r in (parts[2].split("|") if len(parts) == 3 else []) if r)
        keys.append(ApiKey(parts[0], parts[1], roles))
    names = [k.name for k in keys]
    if len(set(names)) != len(names):
        raise ConfigError("API_KEYS names must be unique")
    return tuple(keys)


def decode_key(raw: str) -> bytes:
    """Base64 in the standard or the URL-safe alphabet, padding optional."""
    text = raw.strip().replace("-", "+").replace("_", "/")
    return base64.b64decode(text + "=" * (-len(text) % 4), validate=True)


def _roles(raw: str) -> tuple[str, ...]:
    return tuple(r.strip() for r in raw.split("|") if r.strip())


def _int(env: Mapping[str, str], name: str, default: int, minimum: int = 0) -> int:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} must be an integer") from exc
    if value < minimum:
        raise ConfigError(f"{name} must be at least {minimum}")
    return value


def _float(env: Mapping[str, str], name: str, default: float | None) -> float | None:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} must be a number") from exc


def _bool(env: Mapping[str, str], name: str, default: bool) -> bool:
    raw = env.get(name, "").strip().lower()
    if not raw:
        return default
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    raise ConfigError(f"{name} must be true or false")


@dataclass(frozen=True)
class Settings:
    database_url: str = "postgresql+psycopg://agentbuilder:agentbuilder@localhost:5434/agentbuilder"
    api_keys: tuple[ApiKey, ...] = ()
    ui_user: str = "admin"
    ui_password: str = "admin"
    ui_roles: tuple[str, ...] = ()
    secrets_key: str = ""
    models_file: str = str(REPO_ROOT / "config" / "models.yaml")
    prices_file: str = str(REPO_ROOT / "config" / "prices.yaml")
    llm_mode: str = "mock"
    llm_base_url: str = ""
    llm_api_key: str = ""
    llm_model: str = "default"
    workers: int = 4
    store_content: bool = True
    projects_dir: str = "/data/projects"
    project_workers: int = 2
    project_memory_mb: int = 256
    project_timeout_s: int = 600
    project_max_upload_mb: int = 50
    egress_proxy_url: str = ""
    pip_index_url: str = ""
    principal_signing_key: str = ""
    approval_webhook_url: str = ""
    approval_webhook_secret: str = ""
    otel_endpoint: str = ""
    otel_capture_content: bool = False
    log_level: str = "info"
    # advanced
    approval_sweep_interval_s: float = 30.0
    default_run_max_total_tokens: int | None = None
    default_run_max_cost: float | None = None
    find_links: str = field(default_factory=lambda: str(REPO_ROOT / "wheels"))
    project_build_timeout_s: int = 900
    cookie_secure: bool = False
    # platform (all empty = standalone)
    base_path: str = ""
    platform_url: str = ""
    platform_login_url: str = ""
    platform_session_key: str = ""
    rag_internal_url: str = ""

    version: str = __version__

    # -- derived -----------------------------------------------------------------------------------

    @property
    def psycopg_dsn(self) -> str:
        """The URL in the form psycopg and the SDK stores expect (no SQLAlchemy driver suffix)."""
        return re.sub(r"^postgresql\+\w+://", "postgresql://", self.database_url)

    @property
    def sync_database_url(self) -> str:
        return re.sub(r"^postgresql(\+\w+)?://", "postgresql+psycopg://", self.database_url)

    @property
    def data_dir(self) -> Path:
        return Path(self.projects_dir).parent

    @property
    def principal_key_bytes(self) -> bytes | None:
        if not self.principal_signing_key:
            return None
        return base64.b64decode(self.principal_signing_key)

    @property
    def platform_key_bytes(self) -> bytes | None:
        """The key the platform signs its session cookie with; without it platform cookies are not accepted."""
        if not self.platform_session_key:
            return None
        return decode_key(self.platform_session_key)

    @property
    def rag_url(self) -> str:
        """Where Enterprise RAG sits below the platform origin (empty standalone)."""
        return f"{self.platform_url.rstrip('/')}/rag" if self.platform_url else ""

    @property
    def session_cookie_name(self) -> str:
        """The console's own cookie. Next to the platform (which owns ``atliq_session``) it gets another name."""
        return "atliq_builder_session" if (self.base_path or self.platform_session_key) else "atliq_session"

    @property
    def cookie_path(self) -> str:
        return self.base_path or "/"

    def repr_safe(self) -> dict[str, object]:
        """A description for logs and diagnostics that never includes secrets."""
        return {
            "llm_mode": self.llm_mode,
            "workers": self.workers,
            "project_workers": self.project_workers,
            "store_content": self.store_content,
            "otel": bool(self.otel_endpoint),
            "api_keys": [k.name for k in self.api_keys],
        }

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Settings:
        e = os.environ if env is None else env
        signing = e.get("PRINCIPAL_SIGNING_KEY", "").strip()
        if signing:
            try:
                key = base64.b64decode(signing, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ConfigError("PRINCIPAL_SIGNING_KEY must be base64") from exc
            if len(key) < 32:
                raise ConfigError("PRINCIPAL_SIGNING_KEY must decode to at least 32 bytes")
        platform_key = e.get("PLATFORM_SESSION_KEY", "").strip()
        if platform_key:
            try:
                decoded = decode_key(platform_key)
            except (binascii.Error, ValueError) as exc:
                raise ConfigError("PLATFORM_SESSION_KEY must be base64") from exc
            if len(decoded) < 32:
                raise ConfigError("PLATFORM_SESSION_KEY must decode to at least 32 bytes")
        try:
            base_path = normalize_base_path(e.get("BASE_PATH", ""))
            platform_url = check_url_setting("PLATFORM_URL", e.get("PLATFORM_URL", ""))
            platform_login_url = check_url_setting("PLATFORM_LOGIN_URL", e.get("PLATFORM_LOGIN_URL", ""))
            rag_internal_url = check_url_setting("RAG_INTERNAL_URL", e.get("RAG_INTERNAL_URL", ""))
        except PathError as exc:
            raise ConfigError(str(exc)) from exc
        mode = (e.get("LLM_MODE", "mock").strip() or "mock").lower()
        if mode not in ("mock", "live"):
            raise ConfigError("LLM_MODE must be mock or live")
        defaults = cls()
        return cls(
            database_url=e.get("DATABASE_URL", "").strip() or defaults.database_url,
            api_keys=parse_api_keys(e.get("API_KEYS", "")),
            ui_user=e.get("UI_USER", "").strip() or "admin",
            ui_password=e.get("UI_PASSWORD", "") or "admin",
            ui_roles=_roles(e.get("UI_ROLES", "")),
            secrets_key=e.get("SECRETS_KEY", "").strip(),
            models_file=e.get("MODELS_FILE", "").strip() or defaults.models_file,
            prices_file=e.get("PRICES_FILE", "").strip() or defaults.prices_file,
            llm_mode=mode,
            llm_base_url=e.get("LLM_BASE_URL", "").strip(),
            llm_api_key=e.get("LLM_API_KEY", "").strip(),
            llm_model=e.get("LLM_MODEL", "").strip() or "default",
            workers=_int(e, "WORKERS", 4, 1),
            store_content=_bool(e, "STORE_CONTENT", True),
            projects_dir=e.get("PROJECTS_DIR", "").strip() or defaults.projects_dir,
            project_workers=_int(e, "PROJECT_WORKERS", 2, 1),
            project_memory_mb=_int(e, "PROJECT_MEMORY_MB", 256, 16),
            project_timeout_s=_int(e, "PROJECT_TIMEOUT_S", 600, 1),
            project_max_upload_mb=_int(e, "PROJECT_MAX_UPLOAD_MB", 50, 1),
            egress_proxy_url=e.get("EGRESS_PROXY_URL", "").strip(),
            pip_index_url=e.get("PIP_INDEX_URL", "").strip(),
            principal_signing_key=signing,
            approval_webhook_url=e.get("APPROVAL_WEBHOOK_URL", "").strip(),
            approval_webhook_secret=e.get("APPROVAL_WEBHOOK_SECRET", ""),
            otel_endpoint=e.get("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip(),
            otel_capture_content=_bool(e, "OTEL_CAPTURE_CONTENT", False),
            log_level=(e.get("LOG_LEVEL", "").strip() or "info").lower(),
            approval_sweep_interval_s=_float(e, "APPROVAL_SWEEP_INTERVAL_S", 30.0) or 30.0,
            default_run_max_total_tokens=_int(e, "RUN_DEFAULT_MAX_TOTAL_TOKENS", 0) or None,
            default_run_max_cost=_float(e, "RUN_DEFAULT_MAX_COST", None),
            find_links=e.get("UV_FIND_LINKS", "").strip() or defaults.find_links,
            project_build_timeout_s=_int(e, "PROJECT_BUILD_TIMEOUT_S", 900, 10),
            cookie_secure=_bool(e, "COOKIE_SECURE", False),
            base_path=base_path,
            platform_url=platform_url,
            platform_login_url=platform_login_url,
            platform_session_key=platform_key,
            rag_internal_url=rag_internal_url.rstrip("/"),
        )
