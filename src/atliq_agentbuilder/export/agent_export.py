"""``POST /v1/agents/{id}/export``: a spec agent as a complete project repository.

The project is rendered by the SDK's ``render_agent_project``; this module supplies its inputs (the version's
document, the registry tools it uses, the model aliases, prices and optional run inputs), adds a lock file when one
can be produced, and proves that no secret value ended up in the archive.
"""

from __future__ import annotations

import asyncio
import copy
import logging
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

from atliq.errors import ConfigurationError
from atliq.export import render_agent_project
from atliq.export._files import ProjectFiles
from atliq.version import __version__ as sdk_version

from atliq_agentbuilder.core.errors import ApiError, conflict, not_found, validation
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.export.manifest import export_settings, referenced_registry_tools
from atliq_agentbuilder.export.samples import apply_input, infer_input
from atliq_agentbuilder.platform.tool_registry import secret_refs

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

log = logging.getLogger("atliq.export")

LOCK_TIMEOUT_S = 180
MIN_SECRET_SCAN = 8  # shorter values would match unrelated text

LOCK_MISSING_NOTE = """

## Lock file

`uv.lock` was not produced when this project was exported (no package index was reachable). Run `uv lock` before
`uv sync` or `make install`; the bundled `wheels/` directory provides the SDK.
"""


def _wheel_path(find_links: str) -> Path | None:
    for candidate in sorted(Path(find_links).glob("atliq_sdk-*.whl")):
        return candidate
    return None


def _lock_sync(files: ProjectFiles, wheel: Path) -> tuple[bytes, bytes | None] | None:
    """Resolve ``uv.lock`` for the exported ``pyproject.toml`` against the bundled SDK wheel (best effort), and the
    fully pinned, hashed ``requirements.lock`` that follows from it (``None`` when that export fails)."""
    work = Path(tempfile.mkdtemp(prefix="atliq-export-"))
    try:
        files.write_to(work)
        (work / "wheels").mkdir(exist_ok=True)
        shutil.copy2(wheel, work / "wheels" / wheel.name)
        proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "uv",
                "lock",
                "--no-progress",
                "--python",
                f"{sys.version_info.major}.{sys.version_info.minor}",
            ],
            cwd=work,
            capture_output=True,
            text=True,
            timeout=LOCK_TIMEOUT_S,
            stdin=subprocess.DEVNULL,
        )
        lock = work / "uv.lock"
        if proc.returncode != 0 or not lock.is_file():
            log.info(
                "uv lock failed for an export: %s",
                (proc.stderr or proc.stdout).strip().splitlines()[-1:] or "no output",
            )
            return None
        pinned = work / "requirements.lock"
        exported = subprocess.run(
            [
                sys.executable,
                "-m",
                "uv",
                "export",
                "--frozen",
                "--no-dev",
                "--no-emit-project",
                "--no-header",
                "--format",
                "requirements-txt",
                "-o",
                str(pinned),
            ],
            cwd=work,
            capture_output=True,
            text=True,
            timeout=LOCK_TIMEOUT_S,
            stdin=subprocess.DEVNULL,
        )
        requirements = pinned.read_bytes() if exported.returncode == 0 and pinned.is_file() else None
        return lock.read_bytes(), requirements
    except (subprocess.TimeoutExpired, OSError) as exc:
        log.info("uv lock could not run for an export: %s", type(exc).__name__)
        return None
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _with_uv_config(pyproject: str) -> str:
    return pyproject.rstrip("\n") + '\n\n[tool.uv]\nfind-links = ["wheels"]\n'


async def build_project(
    ctx: AppContext, agent_id: str, version: int | None, include_run_samples: bool, *, lock: bool = True
) -> tuple[ProjectFiles, int]:
    """The project files of ``agent_id`` at ``version`` (default: live) and the version used."""
    async with ctx.db.session() as s:
        agent = await repo.get_agent(s, agent_id)
        if agent is None:
            raise not_found("AGENT_NOT_FOUND", f"No agent '{agent_id}'")
        if agent.source != "spec":
            raise conflict(
                "NOT_A_SPEC_AGENT", f"Agent '{agent_id}' is a code project: there is nothing to render"
            )
        number = version or agent.live_version
        row = await repo.get_agent_version(s, agent_id, number)
        if row is None:
            raise not_found("VERSION_NOT_FOUND", f"Agent '{agent_id}' has no version {number}")
        doc = copy.deepcopy(row.definition)
        tools = {t.name: t for t in await repo.all_tools(s)}
        samples = await repo.recent_run_inputs(s, agent_id, 20) if include_run_samples else []
    settings = export_settings(doc, tools, ctx.models, ctx.prices, ctx.settings, samples, sdk_version)
    try:
        files = render_agent_project(doc, doc["metadata"]["id"], settings)
    except ConfigurationError as exc:
        raise validation(
            str(exc), [{"path": "spec", "message": str(exc)}], code=getattr(exc, "code", "EXPORT_FAILED")
        ) from exc
    sample = infer_input(doc, tools)
    if sample is not None:
        apply_input(files, sample)
    wheel = _wheel_path(ctx.settings.find_links)
    if wheel is not None:
        files.add(f"wheels/{wheel.name}", wheel.read_bytes())
        files.add("pyproject.toml", _with_uv_config(files.text("pyproject.toml")))
        locked = await asyncio.to_thread(_lock_sync, files, wheel) if lock else None
        if locked is not None:
            files.add("uv.lock", locked[0])
            if locked[1]:
                files.add("requirements.lock", locked[1])
        else:
            files.add("README.md", files.text("README.md").rstrip("\n") + LOCK_MISSING_NOTE)
    else:
        files.add("README.md", files.text("README.md").rstrip("\n") + LOCK_MISSING_NOTE)
    used_secrets = sorted(
        {name for row in referenced_registry_tools(doc, tools).values() for name in secret_refs(row.config)}
    )
    await _assert_no_secrets(ctx, files, used_secrets)
    return files, number


async def _assert_no_secrets(ctx: AppContext, files: ProjectFiles, names: list[str]) -> None:
    """The secrets the agent's tools use must not appear anywhere in the project (other secrets, such as a value that is
    also a plain URL in a tool configuration, are not the exporter's business)."""
    values = [v for v in (await ctx.secrets.load(names)).values() if len(v) >= MIN_SECRET_SCAN]
    if not values:
        return
    for path, content in files.items():
        if path.startswith("wheels/") or path == "uv.lock":
            continue
        text = content.decode("utf-8", "replace")
        if any(v in text for v in values):
            log.error("an export would contain a secret value (%s): refused", path)
            raise ApiError(
                500,
                "EXPORT_SECRET_LEAK",
                "The export was refused because a file would contain a secret value",
            )


async def export_agent(
    ctx: AppContext, agent_id: str, version: int | None, include_run_samples: bool
) -> tuple[bytes, str]:
    files, number = await build_project(ctx, agent_id, version, include_run_samples)
    return files.to_zip_bytes(), f"{agent_id}-v{number}.zip"
