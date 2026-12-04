"""Builds an uploaded project: unpack, ``uv venv``, ``uv pip sync`` from the lock file, dry import.

The bundled SDK wheel is found through ``UV_FIND_LINKS``; other packages come from ``PIP_INDEX_URL`` (or the
default index). A project's own ``uv`` configuration is ignored, and source distributions are not built.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import sys
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING

from atliq.agents.projects import Manifest, validate_project

from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.projects.runner_client import run_command, venv_python

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

log = logging.getLogger("atliq.builder")

UV = [sys.executable, "-m", "uv"]


class ProjectBuilder:
    """Runs builds one at a time in the background and keeps each version's build log current."""

    def __init__(self, ctx: AppContext) -> None:
        self.ctx = ctx
        self._tasks: set[asyncio.Task[None]] = set()
        self._gate = asyncio.Semaphore(1)

    def submit(self, project_id: str, version: int, prefix: str = "") -> asyncio.Task[None]:
        task = asyncio.ensure_future(self._build(project_id, version, prefix))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def stop(self) -> None:
        for task in list(self._tasks):
            task.cancel()
        for task in list(self._tasks):
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task

    async def wait_idle(self) -> None:
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)

    # -- one build -------------------------------------------------------------------------------------

    async def _build(self, project_id: str, version: int, prefix: str) -> None:
        async with self._gate:
            log_lines: list[str] = []
            flush_task: asyncio.Task[None] | None = None
            dirty = asyncio.Event()

            def on_line(line: str) -> None:
                log_lines.append(line)
                dirty.set()

            async def flusher() -> None:
                while True:
                    await dirty.wait()
                    dirty.clear()
                    await asyncio.sleep(0.4)
                    await self._write_log(project_id, version, log_lines)

            try:
                async with self.ctx.db.session() as s:
                    project = await s.get(m.Project, project_id)
                    pv = await s.get(m.ProjectVersion, (project_id, version))
                    if project is None or pv is None:
                        return
                    pv.status = "building"
                    pv.build_log = ""
                    name = project.name
                    manifest = Manifest.model_validate({k: v for k, v in pv.manifest.items()})
                flush_task = asyncio.ensure_future(flusher())
                error = await self._steps(name, version, prefix, manifest, on_line)
            except asyncio.CancelledError:
                with contextlib.suppress(Exception):
                    await self._finish(project_id, version, log_lines, "failed", "the build was interrupted")
                raise
            except Exception as exc:
                log.exception("build of %s v%s crashed", project_id, version)
                error = f"{type(exc).__name__}: {exc}"
                log_lines.append(f"build crashed: {error}")
            finally:
                if flush_task is not None:
                    flush_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await flush_task
            await self._finish(project_id, version, log_lines, "failed" if error else "ready", error)

    async def _steps(
        self, name: str, version: int, prefix: str, manifest: Manifest, on_line: Callable[[str], None]
    ) -> str | None:
        ctx = self.ctx
        say = on_line
        storage = ctx.storage
        say(f"building {name} v{version}")
        root = await asyncio.to_thread(storage.unpack, name, version, prefix)
        say(f"unpacked to {root}")
        env = self._env()
        py = f"{sys.version_info.major}.{sys.version_info.minor}"
        code = await run_command(
            [*UV, "--no-config", "venv", "--python", py, str(root / ".venv")],
            cwd=root,
            env=env,
            on_line=say,
            timeout_s=ctx.settings.project_build_timeout_s,
        )
        if code != 0:
            return f"uv venv failed with exit code {code}"
        requirements = await self._requirements_file(root, env, say)
        if requirements is None:
            return "could not read the pins of uv.lock (uv export failed); see the log above"
        sync = [
            *UV,
            "--no-config",
            "pip",
            "sync",
            "--python",
            str(venv_python(root)),
            "--no-build",
            requirements,
        ]
        if ctx.settings.pip_index_url:
            sync[sync.index("sync") + 1 : sync.index("sync") + 1] = [
                "--index-url",
                ctx.settings.pip_index_url,
            ]
        code = await run_command(
            sync, cwd=root, env=env, on_line=say, timeout_s=ctx.settings.project_build_timeout_s
        )
        if code != 0:
            return f"installing the lock file failed with exit code {code}"
        say("dry import of the entrypoint")
        report = await asyncio.to_thread(validate_project, root, dry_import=True, import_timeout_s=60.0)
        for issue in report.errors:
            say(f"{issue.path}: {issue.message}")
        if not report.ok:
            return "; ".join(f"{i.path}: {i.message}" for i in report.errors)
        say("ok: the entrypoint imports")
        _ = manifest
        return None

    async def _requirements_file(
        self, root: Path, env: dict[str, str], say: Callable[[str], None]
    ) -> str | None:
        """The file to install: ``requirements.lock`` when it is a resolved lock (hashed pins), else the pins of
        ``uv.lock`` (a project exported with a starting-point ``requirements.lock`` carries its resolved ``uv.lock``)."""
        lock = root / "requirements.lock"
        if lock.is_file() and "--hash=" in lock.read_text(encoding="utf-8", errors="replace"):
            return "requirements.lock"
        if not (root / "uv.lock").is_file():
            return "requirements.lock"
        say("requirements.lock is not fully pinned: installing the pins of uv.lock")
        out = "requirements.from-uv-lock.txt"
        cmd = [
            *UV,
            "--no-config",
            "export",
            "--quiet",
            "--frozen",
            "--no-dev",
            "--no-emit-project",
            "--no-header",
            "--format",
            "requirements-txt",
            "-o",
            out,
        ]
        code = await run_command(
            cmd, cwd=root, env=env, on_line=say, timeout_s=self.ctx.settings.project_build_timeout_s
        )
        return out if code == 0 else None

    def _env(self) -> dict[str, str]:
        keep = (
            "PATH",
            "PATHEXT",
            "SYSTEMROOT",
            "SYSTEMDRIVE",
            "WINDIR",
            "COMSPEC",
            "TEMP",
            "TMP",
            "TMPDIR",
            "HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "XDG_CACHE_HOME",
            "UV_CACHE_DIR",
            "UV_PYTHON_INSTALL_DIR",
            "UV_OFFLINE",
            "SSL_CERT_FILE",
            "REQUESTS_CA_BUNDLE",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
            "LANG",
            "LC_ALL",
        )
        upper = {k.upper() for k in keep}
        env = {k: v for k, v in os.environ.items() if k.upper() in upper}
        env["UV_FIND_LINKS"] = self.ctx.settings.find_links
        env["PYTHONUTF8"] = "1"
        return env

    async def _write_log(self, project_id: str, version: int, lines: list[str]) -> None:
        async with self.ctx.db.session() as s:
            pv = await s.get(m.ProjectVersion, (project_id, version))
            if pv is not None:
                pv.build_log = "\n".join(lines)

    async def _finish(
        self, project_id: str, version: int, lines: list[str], status: str, error: str | None
    ) -> None:
        now = datetime.now(UTC)
        if error:
            lines.append(f"build failed: {error}")
        async with self.ctx.db.session() as s:
            pv = await s.get(m.ProjectVersion, (project_id, version))
            project = await s.get(m.Project, project_id)
            if pv is None or project is None:
                return
            pv.status = status
            pv.error = error
            pv.built_at = now
            pv.build_log = "\n".join(lines)
            if status == "ready":
                project.live_version = version
                project.updated_at = now
                manifest = pv.manifest.get("project", {})
                await repo.create_agent(
                    s,
                    agent_id=project.name,
                    name=project.name,
                    description=manifest.get("description") or project.description,
                    definition=None,
                    created_by=pv.created_by,
                    source="project",
                    project_id=project.id,
                    live_version=version,
                )
        log.info("build finished", extra={"project": project_id, "version": version, "status": status})
