"""What the platform tells the SDK exporter about an agent: its tools, model aliases, prices and run samples.

Secrets never appear here. A ``{{ secrets.name }}`` template stays a template; the exporter turns it into the
environment variable ``NAME``.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from atliq_agentbuilder.config import Settings
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.platform.modelcfg import ModelsConfig, PlatformPriceTable
from atliq_agentbuilder.platform.tool_registry import DEFAULT_SCHEMA

COMMON_KEYS = ("side_effects", "idempotent", "timeout_s", "retry", "approval", "forward_principal")


def tool_definition(row: m.Tool) -> dict[str, Any]:
    """A registry tool as the SDK exporter's ``settings["tools"][name]``."""
    cfg = row.config
    out: dict[str, Any] = {"type": row.type}
    if row.description:
        out["description"] = row.description
    for key in COMMON_KEYS:
        if cfg.get(key) is not None:
            out[key] = cfg[key]
    if row.type == "rest":
        for key in ("method", "url", "headers", "query", "body", "response_path"):
            if cfg.get(key) is not None:
                out[key] = cfg[key]
        out["input_schema"] = row.input_schema or DEFAULT_SCHEMA
    elif row.type == "mcp":
        out["url"] = cfg["url"]
        if cfg.get("headers"):
            out["headers"] = cfg["headers"]
        if cfg.get("tool"):
            out["tool"] = cfg["tool"]
        out["discovered"] = row.discovered or []
    elif row.type == "knowledge":
        for key in ("base_url", "api_key_secret", "collection", "top_k", "filters"):
            if cfg.get(key) is not None:
                out[key] = cfg[key]
    return out


def referenced_registry_tools(doc: Mapping[str, Any], rows: Mapping[str, m.Tool]) -> dict[str, m.Tool]:
    """The registry entries the spec lists in ``spec.tools`` (an MCP tool named ``server.tool`` is the entry ``server``)."""
    used: dict[str, m.Tool] = {}
    for ref in doc.get("spec", {}).get("tools", []) or []:
        if not isinstance(ref, str):
            continue
        row = rows.get(ref) or rows.get(ref.split(".", 1)[0])
        if row is not None:
            used[row.name] = row
    return used


def model_aliases(doc: Mapping[str, Any]) -> list[str]:
    body = doc.get("spec", {})
    aliases = {body.get("model", "default")}
    for step in body.get("workflow", {}).get("steps", []):
        if isinstance(step, Mapping) and step.get("model"):
            aliases.add(step["model"])
    return sorted(aliases)


def export_settings(
    doc: Mapping[str, Any],
    rows: Mapping[str, m.Tool],
    models: ModelsConfig,
    prices: PlatformPriceTable,
    settings: Settings,
    run_samples: list[Any],
    sdk_version: str,
) -> dict[str, Any]:
    used = referenced_registry_tools(doc, rows)
    aliases = [a for a in model_aliases(doc) if a in models.aliases]
    out: dict[str, Any] = {
        "tools": {name: tool_definition(row) for name, row in used.items()},
        "models": {
            a: {
                "base_url": models.aliases[a].base_url or None,
                "model": models.aliases[a].model or a,
                "supports_json_schema": models.aliases[a].supports_json_schema,
            }
            for a in aliases
        },
        "memory_mb": settings.project_memory_mb,
        "timeout_s": settings.project_timeout_s,
        "sdk_version": sdk_version,
    }
    price_map: dict[str, list[Any]] = {}
    for a in aliases:
        price = prices.price_of(models.aliases[a].model or a)
        if price is not None:
            price_map[a] = [price[0], price[1], price[2]]
    if price_map:
        out["prices"] = price_map
    if run_samples:
        out["run_samples"] = run_samples
    return out
