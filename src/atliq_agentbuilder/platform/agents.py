"""Spec agents: parsing, validation and saving.

Validation is the SDK's ``validate_spec`` over the registry's tool names, plus what only the platform knows: model
aliases, prices, built-in tool types and the principal signer.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

import yaml
from atliq.agents.budgets import Budget, require_prices
from atliq.agents.spec import validate_spec
from atliq.errors import PriceUnknown
from fastapi import Request
from sqlalchemy.ext.asyncio import AsyncSession

from atliq_agentbuilder.api.schemas import Issue, ValidationResult
from atliq_agentbuilder.core.errors import ApiError, conflict, validation
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform.tool_registry import exposed_names

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

YAML_TYPES = ("yaml", "x-yaml")
#: Error codes that give the 422 response its own code (first match wins).
SPECIAL_CODES = ("CONNECTOR_NOT_AVAILABLE", "PRINCIPAL_SIGNER_REQUIRED")


async def parse_document(request: Request) -> dict[str, Any]:
    """The request body as a document: ``application/json`` or ``application/yaml``."""
    raw = await request.body()
    ctype = request.headers.get("content-type", "").lower()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise validation(
            "The document is not UTF-8 text",
            [{"path": "<document>", "message": "not UTF-8"}],
            code="INVALID_DOCUMENT",
        ) from exc
    try:
        doc = yaml.safe_load(text) if any(t in ctype for t in YAML_TYPES) else _json_or_yaml(text)
    except yaml.YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        where = f" (line {mark.line + 1}, column {mark.column + 1})" if mark is not None else ""
        raise validation(
            f"The document is not valid YAML{where}",
            [{"path": "<document>", "message": str(getattr(exc, "problem", None) or exc)}],
            code="INVALID_DOCUMENT",
        ) from exc
    except ValueError as exc:
        raise validation(
            "The document is not valid JSON",
            [{"path": "<document>", "message": str(exc)}],
            code="INVALID_DOCUMENT",
        ) from exc
    if not isinstance(doc, dict):
        raise validation(
            "The document must be a mapping",
            [{"path": "<document>", "message": "expected an object"}],
            code="INVALID_DOCUMENT",
        )
    return doc


def _json_or_yaml(text: str) -> Any:
    import json

    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        stripped = text.lstrip()
        if stripped.startswith(("{", "[")):
            raise ValueError(str(exc)) from exc
        return yaml.safe_load(text)  # a client that did not set the content type


async def registry_tools(s: AsyncSession) -> dict[str, m.Tool]:
    return {t.name: t for t in await repo.all_tools(s)}


async def validate_document(ctx: AppContext, s: AsyncSession, doc: Mapping[str, Any]) -> ValidationResult:
    """The full validation report of a document (nothing is saved)."""
    tools = await registry_tools(s)
    known = [name for t in tools.values() for name in exposed_names(t)]
    report = validate_spec(dict(doc), known_tools=known)
    errors = [Issue(path=i.path, message=i.message, code=i.code) for i in report.errors]
    warnings = [Issue(path=i.path, message=i.message, code=i.code) for i in report.warnings]
    if not report.errors:
        errors += _platform_checks(ctx, doc, tools)
    return ValidationResult(valid=not errors, errors=errors, warnings=warnings)


def _platform_checks(ctx: AppContext, doc: Mapping[str, Any], tools: Mapping[str, m.Tool]) -> list[Issue]:
    out: list[Issue] = []
    body = doc.get("spec", {})
    for i, ref in enumerate(body.get("tools") or []):
        path = f"spec.tools[{i}]"
        if isinstance(ref, Mapping):
            out.append(
                Issue(
                    path=path,
                    message=f"connector '{ref.get('toolkit')}' is not available: spec agents use rest, mcp and knowledge tools; custom connectors run in code projects",
                    code="CONNECTOR_NOT_AVAILABLE",
                )
            )
        elif isinstance(ref, str) and ref.startswith("mcp://"):
            out.append(
                Issue(
                    path=path,
                    message="register the MCP server as a tool and list its tool names",
                    code="UNKNOWN_TOOL",
                )
            )
        elif isinstance(ref, str):
            row = tools.get(ref) or tools.get(ref.split(".", 1)[0])
            if (
                row is not None
                and row.config.get("forward_principal")
                and not ctx.settings.principal_signing_key
            ):
                out.append(
                    Issue(
                        path=path,
                        message=f"tool '{ref}' forwards the principal but PRINCIPAL_SIGNING_KEY is not configured",
                        code="PRINCIPAL_SIGNER_REQUIRED",
                    )
                )
    aliases: dict[str, str] = {}
    if body.get("model", "default"):
        aliases["spec.model"] = body.get("model", "default")
    for i, step in enumerate(body.get("workflow", {}).get("steps", [])):
        if isinstance(step, Mapping) and step.get("model"):
            aliases[f"spec.workflow.steps[{i}].model"] = step["model"]
    for path, alias in aliases.items():
        if alias not in ctx.models.aliases:
            out.append(
                Issue(
                    path=path,
                    message=f"unknown model alias '{alias}' (configured: {', '.join(sorted(ctx.models.aliases))})",
                    code="UNKNOWN_MODEL",
                )
            )
    out += _price_checks(ctx, body, [a for a in aliases.values() if a in ctx.models.aliases])
    return out


def _price_checks(ctx: AppContext, body: Mapping[str, Any], aliases: list[str]) -> list[Issue]:
    budget = body.get("budget") or {}
    max_costs = []
    if budget.get("max_cost") is not None:
        max_costs.append(("spec.budget.max_cost", budget.get("currency", "USD")))
    for i, w in enumerate(budget.get("windows") or []):
        if w.get("max_cost") is not None:
            max_costs.append((f"spec.budget.windows[{i}].max_cost", "USD"))
    out: list[Issue] = []
    names = sorted({ctx.models.model_name(a) for a in aliases})
    for path, currency in max_costs:
        try:
            require_prices(Budget(max_cost=1.0, currency=currency), ctx.prices, names)
        except PriceUnknown as exc:
            out.append(Issue(path=path, message=str(exc), code="PRICE_UNKNOWN"))
    return out


def raise_if_invalid(result: ValidationResult) -> None:
    if result.valid:
        return
    code = next((c for c in SPECIAL_CODES if any(e.code == c for e in result.errors)), "VALIDATION_ERROR")
    first = result.errors[0]
    more = f" (+{len(result.errors) - 1} more)" if len(result.errors) > 1 else ""
    raise ApiError(
        422,
        code,
        f"The document is not valid: {first.path}: {first.message}{more}",
        [{"path": e.path, "message": e.message, "code": e.code or ""} for e in result.errors],
    )


async def create_spec_agent(
    ctx: AppContext, doc: dict[str, Any], created_by: str, note: str | None = None
) -> m.Agent:
    async with ctx.db.session() as s:
        result = await validate_document(ctx, s, doc)
        raise_if_invalid(result)
        agent_id = doc["metadata"]["id"]
        existing = await repo.get_agent(s, agent_id)
        if existing is not None:
            raise conflict(
                "AGENT_EXISTS",
                f"An agent '{agent_id}' already exists: use PUT /v1/agents/{agent_id} to change it",
            )
        meta = doc["metadata"]
        return await repo.create_agent(
            s,
            agent_id=agent_id,
            name=meta["name"],
            description=meta.get("description"),
            definition=doc,
            created_by=created_by,
            note=note,
        )


async def replace_spec_agent(
    ctx: AppContext, agent_id: str, doc: dict[str, Any], created_by: str, note: str | None
) -> tuple[m.Agent, m.AgentVersion]:
    async with ctx.db.session() as s:
        agent = await repo.get_agent(s, agent_id)
        if agent is None:
            from atliq_agentbuilder.core.errors import not_found

            raise not_found("AGENT_NOT_FOUND", f"No agent '{agent_id}'")
        if agent.source != "spec":
            raise conflict(
                "NOT_A_SPEC_AGENT",
                f"Agent '{agent_id}' is a code project: upload a new project version instead",
            )
        meta_id = (doc.get("metadata") or {}).get("id")
        result = await validate_document(ctx, s, doc)
        if meta_id is not None and meta_id != agent_id:
            result.errors.append(
                Issue(
                    path="metadata.id",
                    message=f"must be '{agent_id}' (the id in the URL)",
                    code="ID_MISMATCH",
                )
            )
            result.valid = False
        raise_if_invalid(result)
        version = await repo.add_agent_version(s, agent, doc, note, created_by)
        return agent, version
