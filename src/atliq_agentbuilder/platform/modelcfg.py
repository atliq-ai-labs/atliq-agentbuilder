"""``models.yaml`` and ``prices.yaml``: model aliases for the SDK ``ModelRegistry`` and the price table."""

from __future__ import annotations

import fnmatch
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml
from atliq.agents.models import FallbackModel, ModelRegistry, OpenAICompatible, PriceTable
from atliq.agents.models.base import Model
from atliq.agents.models.mock import MockModel

from atliq_agentbuilder.config import ConfigError, Settings

_VAR = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


class PlatformPriceTable(PriceTable):
    """A price table whose ``model`` entries may be glob patterns (``"*"`` prices every model)."""

    def _entry(self, model: str | None) -> tuple[float, float, str] | None:
        if model is None:
            return None
        exact = self._prices.get(model)
        if exact is not None:
            return exact
        for pattern, entry in self._prices.items():
            if any(ch in pattern for ch in "*?[") and fnmatch.fnmatchcase(model, pattern):
                return entry
        return None

    def known(self, model: str | None) -> bool:
        return self._entry(model) is not None

    def currency(self, model: str) -> str | None:
        entry = self._entry(model)
        return entry[2] if entry else None

    def cost(self, model: str | None, input_tokens: int, output_tokens: int) -> float | None:
        entry = self._entry(model)
        if entry is None:
            return None
        return (input_tokens * entry[0] + output_tokens * entry[1]) / 1_000_000

    def price_of(self, model: str | None) -> tuple[float, float, str] | None:
        return self._entry(model)


def load_prices(path: str) -> PlatformPriceTable:
    table = PlatformPriceTable()
    p = Path(path)
    if not p.is_file():
        return table
    doc = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    for entry in doc.get("prices", []):
        try:
            table.set(
                str(entry["model"]),
                float(entry.get("input_per_million", 0.0)),
                float(entry.get("output_per_million", 0.0)),
                str(entry.get("currency", "USD")),
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise ConfigError(f"{path}: invalid price entry {entry!r}") from exc
    return table


@dataclass
class AliasConfig:
    alias: str
    provider: str = "openai_compatible"
    base_url: str = ""
    api_key: str = ""
    model: str = ""
    temperature: float | None = None
    max_tokens: int | None = None
    timeout_s: float = 60.0
    supports_json_schema: bool = True
    fallback: list[str] = field(default_factory=list)


def _expand(value: Any, env: Mapping[str, str]) -> Any:
    if isinstance(value, str):
        return _VAR.sub(lambda mt: env.get(mt.group(1), ""), value)
    return value


@dataclass
class ModelsConfig:
    """The configured aliases and how to turn them into models."""

    aliases: dict[str, AliasConfig]
    mode: str = "mock"

    @classmethod
    def load(cls, settings: Settings, env: Mapping[str, str] | None = None) -> ModelsConfig:
        base = dict(os.environ if env is None else env)
        base.update(
            {
                "LLM_BASE_URL": settings.llm_base_url,
                "LLM_API_KEY": settings.llm_api_key,
                "LLM_MODEL": settings.llm_model,
            }
        )
        p = Path(settings.models_file)
        raw: dict[str, Any] = {}
        if p.is_file():
            loaded = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
            if not isinstance(loaded, dict):
                raise ConfigError(f"{p}: expected a mapping of model aliases")
            raw = loaded
        if "default" not in raw:
            raw["default"] = {
                "provider": "openai_compatible",
                "base_url": "${LLM_BASE_URL}",
                "api_key_env": "LLM_API_KEY",
                "model": "${LLM_MODEL}",
            }
        aliases: dict[str, AliasConfig] = {}
        for alias, entry in raw.items():
            if not isinstance(entry, dict):
                raise ConfigError(f"{p}: alias {alias!r} must be a mapping")
            key_env = str(entry.get("api_key_env") or "")
            aliases[str(alias)] = AliasConfig(
                alias=str(alias),
                provider=str(entry.get("provider", "openai_compatible")),
                base_url=str(_expand(entry.get("base_url", ""), base) or ""),
                api_key=str(base.get(key_env, ""))
                if key_env
                else str(_expand(entry.get("api_key", ""), base) or ""),
                model=str(_expand(entry.get("model", ""), base) or alias),
                temperature=entry.get("temperature"),
                max_tokens=entry.get("max_tokens"),
                timeout_s=float(entry.get("timeout_s", 60)),
                supports_json_schema=bool(entry.get("supports_json_schema", True)),
                fallback=[str(x) for x in entry.get("fallback", []) or []],
            )
        for cfg in aliases.values():
            for fb in cfg.fallback:
                if fb not in aliases:
                    raise ConfigError(f"{p}: alias {cfg.alias!r} falls back to unknown alias {fb!r}")
        return cls(aliases=aliases, mode=settings.llm_mode)

    def effective_provider(self, cfg: AliasConfig) -> str:
        return "mock" if self.mode == "mock" or cfg.provider == "mock" else cfg.provider

    def _single(self, cfg: AliasConfig, mock_output: Any, http_client: Any | None = None) -> Model:
        if self.effective_provider(cfg) == "mock":
            return MockModel.default(mock_output=mock_output)
        if cfg.provider != "openai_compatible":
            raise ConfigError(f"alias {cfg.alias!r}: unknown provider {cfg.provider!r}")
        if not cfg.base_url:
            raise ConfigError(f"alias {cfg.alias!r}: base_url is empty (set LLM_BASE_URL or LLM_MODE=mock)")
        extra: dict[str, Any] = {}
        if cfg.temperature is not None:
            extra["temperature"] = cfg.temperature
        if cfg.max_tokens is not None:
            extra["max_tokens"] = cfg.max_tokens
        return OpenAICompatible(
            base_url=cfg.base_url,
            api_key=cfg.api_key or None,
            model=cfg.model,
            timeout_s=cfg.timeout_s,
            supports_native_output=cfg.supports_json_schema,
            extra_body=extra,
            client=http_client,
        )

    def build(self, alias: str, mock_output: Any = None, http_client: Any | None = None) -> Model:
        cfg = self.aliases[alias]
        primary = self._single(cfg, mock_output, http_client)
        if not cfg.fallback or self.mode == "mock":  # mock mode replaces every provider, fallbacks included
            return primary
        return FallbackModel(
            [primary, *(self._single(self.aliases[fb], mock_output, http_client) for fb in cfg.fallback)]
        )

    def registry(
        self, mock_output: Any = None, http_client: Any | None = None, wrap: Any | None = None
    ) -> ModelRegistry:
        """A registry of every alias. ``wrap(alias, model)`` may wrap each model (the run recorder does)."""
        models: dict[str, Model] = {}
        for alias in self.aliases:
            model = self.build(alias, mock_output, http_client)
            models[alias] = wrap(alias, model) if wrap is not None else model
        return ModelRegistry(models)

    def model_name(self, alias: str) -> str:
        cfg = self.aliases[alias]
        return "mock" if self.effective_provider(cfg) == "mock" else cfg.model
