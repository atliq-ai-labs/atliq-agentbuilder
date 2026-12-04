"""The tool registry: validation of tool definitions and the SDK tools built from them.

``rest`` tools become :class:`atliq.agents.rest.RestTool`, ``mcp`` tools wrap the SDK's MCP client and
``knowledge`` tools are the SDK ``KnowledgeTool`` over a ``HostedPipeline``. Secrets are read when a run
(or a test call) starts, only the ones a tool's configuration names, and are never logged or stored.
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import Callable, Mapping
from typing import Any, Literal

import httpx
from atliq.agents.approvals import ApprovalPolicy
from atliq.agents.context import Principal, RunContext
from atliq.agents.idempotency import derive_idempotency_key
from atliq.agents.knowledge import KnowledgeTool
from atliq.agents.mcp import McpClient, McpTool
from atliq.agents.principal import PrincipalSigner
from atliq.agents.rest import RestTool
from atliq.agents.retry import RetryPolicy
from atliq.agents.spec.models import PolicySpec
from atliq.agents.tools import Tool
from atliq.agents.workflow.expressions import ExpressionError, check_template
from atliq.errors import ConnectorError, ToolError
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from atliq_agentbuilder.api.schemas import RetryConfig
from atliq_agentbuilder.core.errors import ApiError, bad_gateway, validation
from atliq_agentbuilder.core.ids import new_id
from atliq_agentbuilder.db import models as m

_SECRET_REF = re.compile(r"\{\{\s*secrets\.([A-Za-z0-9_.-]+)\s*\}\}")
DEFAULT_SCHEMA: dict[str, Any] = {"type": "object", "additionalProperties": True}
MCP_REVISIONS = ("2026-07-28", "2025-11-25")


# ------------------------------------------------------------------------------------------ configuration models


class _Settings(BaseModel):
    """The SDK tool options every registry tool carries (section 6)."""

    model_config = ConfigDict(extra="forbid")

    side_effects: Literal["none", "read", "write"] | None = None
    idempotent: bool | None = None
    retry: RetryConfig | None = None
    approval: dict[str, Any] | None = None
    timeout_s: float | None = Field(default=None, gt=0, le=3600)
    forward_principal: bool = False


class RestConfig(_Settings):
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] = "GET"
    url: str = Field(min_length=1)
    headers: dict[str, str] | None = None
    query: dict[str, Any] | None = None
    body: dict[str, Any] | None = None
    response_path: str | None = None


class McpConfig(_Settings):
    url: str = Field(min_length=1)
    headers: dict[str, str] | None = None
    tool: str | None = Field(
        default=None, description="Wrap this one tool of the server under the registry name."
    )


class KnowledgeConfig(_Settings):
    base_url: str = Field(min_length=1)
    api_key_secret: str = Field(min_length=1)
    collection: str = Field(min_length=1)
    top_k: int = Field(default=5, ge=1, le=100)
    filters: dict[str, Any] | None = None


_CONFIG_MODELS: dict[str, type[_Settings]] = {
    "rest": RestConfig,
    "mcp": McpConfig,
    "knowledge": KnowledgeConfig,
}


def _details(prefix: str, exc: ValidationError) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for err in exc.errors():
        path = prefix + "".join((f"[{p}]" if isinstance(p, int) else f".{p}") for p in err["loc"])
        out.append({"path": path, "message": err["msg"]})
    return out


def validate_config(
    tool_type: str, config: Mapping[str, Any], input_schema: Mapping[str, Any] | None
) -> dict[str, Any]:
    """Validate a tool definition and return the normalized configuration (422 with paths otherwise)."""
    model = _CONFIG_MODELS.get(tool_type)
    if model is None:
        raise validation("Unknown tool type", [{"path": "type", "message": "must be rest, mcp or knowledge"}])
    try:
        parsed = model.model_validate(dict(config))
    except ValidationError as exc:
        raise validation("The tool configuration is not valid", _details("config", exc)) from exc
    problems: list[dict[str, str]] = []
    if tool_type == "knowledge" and parsed.forward_principal:
        problems.append(
            {"path": "config.forward_principal", "message": "knowledge tools do not forward the principal"}
        )
    if parsed.approval is not None:
        try:
            policy = PolicySpec.model_validate(parsed.approval)
            ApprovalPolicy.from_spec(policy.model_dump())
            for rule in policy.rules:
                check_template(rule.when)
        except ValidationError as exc:
            problems += _details("config.approval", exc)
        except (ExpressionError, Exception) as exc:  # a policy that does not parse
            problems.append({"path": "config.approval", "message": str(getattr(exc, "message", exc))})
    for path, text in _templates(parsed):
        try:
            check_template(text)
        except ExpressionError as exc:
            problems.append({"path": path, "message": exc.message})
    if input_schema is not None:
        import jsonschema

        try:
            jsonschema.Draft202012Validator.check_schema(dict(input_schema))
        except jsonschema.SchemaError as exc:
            problems.append({"path": "input_schema", "message": f"not a valid JSON Schema: {exc.message}"})
    if problems:
        raise validation("The tool configuration is not valid", problems)
    return parsed.model_dump(exclude_none=True, mode="json")


def _templates(cfg: _Settings) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    if isinstance(cfg, RestConfig):
        out.append(("config.url", cfg.url))
        for k, v in (cfg.headers or {}).items():
            out.append((f"config.headers.{k}", v))
        out.extend(_walk("config.query", cfg.query))
        out.extend(_walk("config.body", cfg.body))
    elif isinstance(cfg, McpConfig):
        for k, v in (cfg.headers or {}).items():
            out.append((f"config.headers.{k}", v))
    return [(p, t) for p, t in out if "{{" in t or "{%" in t]


def _walk(path: str, value: Any) -> list[tuple[str, str]]:
    if isinstance(value, str):
        return [(path, value)]
    if isinstance(value, dict):
        return [x for k, v in value.items() for x in _walk(f"{path}.{k}", v)]
    if isinstance(value, list):
        return [x for i, v in enumerate(value) for x in _walk(f"{path}[{i}]", v)]
    return []


def secret_refs(config: Mapping[str, Any]) -> set[str]:
    """Names of the secrets a tool configuration refers to."""
    names = set(_SECRET_REF.findall(json.dumps(config, default=str)))
    if config.get("api_key_secret"):
        names.add(str(config["api_key_secret"]))
    return names


def exposed_names(row: m.Tool) -> list[str]:
    """The tool names an agent can list in ``spec.tools`` for this registry entry."""
    if row.type == "mcp" and not row.config.get("tool"):
        return [f"{row.name}.{d['name']}" for d in (row.discovered or []) if "name" in d]
    return [row.name]


def principal_forwarders(rows: list[m.Tool]) -> list[str]:
    return [r.name for r in rows if r.config.get("forward_principal")]


# ------------------------------------------------------------------------------------------ MCP


class PlatformMcpClient(McpClient):
    """Opens the MCP session on first use (the registry builds tools from stored discovery results)."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._init_lock = asyncio.Lock()
        self._initialized = False

    async def ensure(self) -> None:
        async with self._init_lock:
            if not self._initialized:
                await self.initialize()
                self._initialized = True

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any],
        meta: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        await self.ensure()
        return await super().call_tool(name, arguments, meta, extra_headers)


def substitute_secrets(headers: Mapping[str, str] | None, secrets: Mapping[str, str]) -> dict[str, str]:
    """Fill ``{{ secrets.name }}`` in header values. A missing secret fails without naming a value."""

    def fill(match: re.Match[str]) -> str:
        name = match.group(1)
        if name not in secrets:
            raise ToolError(f"secret '{name}' is not set")
        return secrets[name]

    return {k: _SECRET_REF.sub(fill, v) for k, v in (headers or {}).items()}


async def discover_mcp(
    url: str,
    headers: Mapping[str, str] | None,
    secrets: Mapping[str, str],
    *,
    timeout_s: float = 15.0,
    client: httpx.AsyncClient | None = None,
) -> list[dict[str, Any]]:
    """List the tools of an MCP server (revision 2026-07-28 first, then 2025-11-25)."""
    try:
        mcp = McpClient(url, substitute_secrets(headers, secrets), client=client, timeout_s=timeout_s)
    except ToolError as exc:
        raise bad_gateway("MCP_DISCOVERY_FAILED", exc.message) from exc
    try:
        await mcp.initialize()
        tools = await mcp.list_tools()
    except (ConnectorError, httpx.HTTPError) as exc:
        raise bad_gateway("MCP_DISCOVERY_FAILED", f"Could not list the tools of {url}: {exc}") from exc
    finally:
        await mcp.close()
    return [
        {
            "name": t["name"],
            "description": t.get("description") or t.get("title") or "",
            "inputSchema": t.get("inputSchema") or {"type": "object", "properties": {}},
            **({"annotations": t["annotations"]} if t.get("annotations") else {}),
        }
        for t in tools
        if "name" in t
    ]


# ------------------------------------------------------------------------------------------ building


def _options(cfg: Mapping[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if cfg.get("timeout_s") is not None:
        out["timeout_s"] = float(cfg["timeout_s"])
    if cfg.get("retry"):
        out["retry"] = RetryPolicy.from_dict(dict(cfg["retry"]))
    if cfg.get("approval"):
        out["requires_approval"] = ApprovalPolicy.from_spec(
            PolicySpec.model_validate(cfg["approval"]).model_dump()
        )
    if cfg.get("forward_principal"):
        out["forward_principal"] = True
    if cfg.get("side_effects"):
        out["side_effects"] = cfg["side_effects"]
    if cfg.get("idempotent") is not None:
        out["idempotent"] = bool(cfg["idempotent"])
    return out


REDACTED = "[redacted]"
_MIN_SECRET_LENGTH = 4


def scrub(value: Any, secrets: Mapping[str, str]) -> Any:
    """``value`` with every secret value replaced by ``[redacted]``, in strings, keys and values, at any depth."""
    needles = sorted(
        {v for v in secrets.values() if isinstance(v, str) and len(v) >= _MIN_SECRET_LENGTH},
        key=len,
        reverse=True,
    )
    if not needles:
        return value

    def walk(item: Any) -> Any:
        if isinstance(item, str):
            for needle in needles:
                item = item.replace(needle, REDACTED)
            return item
        if isinstance(item, Mapping):
            return {walk(k): walk(v) for k, v in item.items()}
        if isinstance(item, (list, tuple)):
            return [walk(v) for v in item]
        return item

    return walk(_jsonable(value))


def _scrubbed(tool: Tool, secrets: Mapping[str, str]) -> Tool:
    """Make ``tool.invoke`` hand back neither a secret value in its result nor in its error."""
    invoke = tool.invoke

    async def guarded(ctx: RunContext[Any], arguments: dict[str, Any]) -> Any:
        try:
            result = await invoke(ctx, arguments)
        except ToolError as exc:
            message = scrub(exc.message, secrets)
            if message == exc.message:
                raise
            raise ToolError(message, retryable=exc.retryable) from None
        return scrub(result, secrets)

    tool.invoke = guarded  # type: ignore[method-assign]
    return tool


class ToolBuilder:
    """Builds the SDK tools of registry entries for one run (or one test call)."""

    def __init__(self, secrets: Mapping[str, str], *, http_client: httpx.AsyncClient | None = None) -> None:
        self._secrets = dict(secrets)
        self._http = http_client
        self.mcp_clients: list[PlatformMcpClient] = []
        self.rag_clients: list[httpx.AsyncClient] = []

    def secrets(self) -> Mapping[str, str]:
        return self._secrets

    def build(self, row: m.Tool) -> list[Tool]:
        return [_scrubbed(tool, self._secrets) for tool in self._build(row)]

    def _build(self, row: m.Tool) -> list[Tool]:
        cfg = row.config
        opts = _options(cfg)
        if row.type == "rest":
            rest_opts = dict(opts)
            return [
                RestTool(
                    row.name,
                    cfg.get("method", "GET"),
                    cfg["url"],
                    row.input_schema or DEFAULT_SCHEMA,
                    cfg.get("headers"),
                    cfg.get("body"),
                    description=row.description or "",
                    client=self._http,
                    query=cfg.get("query"),
                    response_path=cfg.get("response_path"),
                    secrets=self.secrets,
                    **rest_opts,
                )
            ]
        if row.type == "mcp":
            client = PlatformMcpClient(
                cfg["url"],
                substitute_secrets(cfg.get("headers"), self._secrets),
                client=self._http,
                timeout_s=float(cfg.get("timeout_s") or 30.0),
            )
            self.mcp_clients.append(client)
            discovered = list(row.discovered or [])
            if cfg.get("tool"):
                remote = str(cfg["tool"])
                definition = next((d for d in discovered if d.get("name") == remote), {"name": remote})
                tool = McpTool(client, remote, definition, **opts)
                tool.name = row.name
                if row.description:
                    tool.description = row.description
                return [tool]
            return [
                McpTool(client, d["name"], d, prefix=row.name + ".", **opts)
                for d in discovered
                if "name" in d
            ]
        if row.type == "knowledge":
            from atliq.rag.client import Client as RagClient

            key = self._secrets.get(str(cfg["api_key_secret"]), "")
            http = httpx.AsyncClient()
            self.rag_clients.append(http)
            rag = RagClient(
                base_url=cfg["base_url"],
                api_key=key or None,
                timeout_s=float(cfg.get("timeout_s") or 30.0),
                client=http,
            )
            kt = KnowledgeTool(
                rag.pipeline(cfg["collection"]),
                top_k=int(cfg.get("top_k") or 5),
                name=row.name,
                description=row.description or None,
                filters=cfg.get("filters") or None,
                timeout_s=float(cfg.get("timeout_s") or 60.0),
            )
            if "retry" in opts:
                kt.retry = opts["retry"]
            if "requires_approval" in opts:
                kt.requires_approval = opts["requires_approval"]
            return [kt]
        raise ApiError(500, "UNKNOWN_TOOL_TYPE", f"Unknown tool type {row.type}")

    async def close(self) -> None:
        for client in self.mcp_clients:
            await client.close()
        self.mcp_clients.clear()
        for http in self.rag_clients:
            await http.aclose()
        self.rag_clients.clear()


async def call_once(
    tool: Tool, args: dict[str, Any], *, principal: Principal | None, signer: PrincipalSigner | None
) -> dict[str, Any]:
    """One call of ``tool`` for the test panel: no retries, never raises for a failing tool."""
    run_id = new_id("run").replace("run_", "test_")
    call_id = new_id("call")
    ctx = RunContext(
        deps=None,
        run_id=run_id,
        step_id="test",
        call_id=call_id,
        idempotency_key=derive_idempotency_key(run_id, "test", call_id),
        principal=principal,
        agent_name="tool-test",
    )
    if tool.forward_principal:
        if signer is None or principal is None:
            return {
                "ok": False,
                "error": "PRINCIPAL_SIGNING_KEY is not set, so the principal cannot be forwarded",
                "result": None,
                "latency_ms": 0,
            }
        ctx.principal_token = signer.sign(principal, run_id=run_id, agent="tool-test")
    started = time.perf_counter()
    try:
        result = await tool.invoke(ctx, args)
        return {
            "ok": True,
            "result": _jsonable(result),
            "error": None,
            "latency_ms": int((time.perf_counter() - started) * 1000),
        }
    except Exception as exc:  # a failing tool is an answer here, not a server error
        return {
            "ok": False,
            "result": None,
            "error": str(getattr(exc, "message", None) or exc),
            "latency_ms": int((time.perf_counter() - started) * 1000),
        }


def _jsonable(value: Any) -> Any:
    from atliq.agents.tools import to_jsonable

    return to_jsonable(value)


SecretsLoader = Callable[[list[str]], Any]
