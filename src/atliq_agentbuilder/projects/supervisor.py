"""Runs project agents: one restricted subprocess (the SDK runner) per run or resume.

At most ``PROJECT_WORKERS`` runners run at once; further runs wait in the queue. The supervisor stores the
runner's ``checkpoint`` and ``paused`` states in ``runs.state`` and creates approvals from ``paused``. A runner that
dies is not restarted: the run fails with ``RUNNER_EXITED`` and ``POST /v1/runs/{id}/resume`` continues it from the
last stored state.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import time
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from atliq.agents.events import event_from_dict
from atliq.agents.projects import Manifest
from atliq.runner.protocol import (
    CheckpointMessage,
    ErrorMessage,
    EventMessage,
    FinishedMessage,
    LogMessage,
    PausedMessage,
    ReadyMessage,
)

from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform import approvals as approvals_mod
from atliq_agentbuilder.platform import outcomes
from atliq_agentbuilder.platform.checkpointer import store_state
from atliq_agentbuilder.platform.events import iso
from atliq_agentbuilder.platform.recorder import RunRecorder
from atliq_agentbuilder.projects import egress
from atliq_agentbuilder.projects.runner_client import RunnerProcess, run_message, system_env, venv_python
from atliq_agentbuilder.telemetry.logging import run_id_var

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

log = logging.getLogger("atliq.supervisor")

POLL_INTERVAL_S = 0.5
CANCEL_GRACE_S = 5.0


def secret_env_name(name: str) -> str:
    """The environment variable a secret becomes: ``crm-token`` is ``CRM_TOKEN``."""
    return re.sub(r"[^A-Z0-9_]", "_", name.upper())


class ProjectSupervisor:
    def __init__(self, ctx: AppContext) -> None:
        self.ctx = ctx
        self._tasks: list[asyncio.Task[None]] = []
        self._wakeups: list[asyncio.Event] = []
        self._active: dict[str, RunnerProcess] = {}
        self._stopping = False

    def start(self) -> None:
        for n in range(self.ctx.settings.project_workers):
            wake = asyncio.Event()
            self._wakeups.append(wake)
            self._tasks.append(asyncio.ensure_future(self._worker(n, wake)))

    def wake(self) -> None:
        for ev in self._wakeups:
            ev.set()

    async def stop(self) -> None:
        self._stopping = True
        for task in self._tasks:
            task.cancel()
        for task in self._tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._tasks.clear()
        self._wakeups.clear()
        for proc in list(self._active.values()):
            proc.kill()

    @property
    def active(self) -> int:
        return len(self._active)

    def cancel(self, run_id: str) -> bool:
        """Ask the runner of ``run_id`` to stop; it is killed after a short grace period."""
        proc = self._active.get(run_id)
        if proc is None:
            return False
        proc.cancel()
        loop = asyncio.get_running_loop()
        loop.call_later(CANCEL_GRACE_S, proc.kill)
        return True

    async def claim(self) -> str | None:
        async with self.ctx.db.session() as s:
            run = await repo.claim_run(s, "project")
            if run is None:
                return None
            await repo.append_event(
                s, run.id, "run.status", {"status": "running", "time": iso(datetime.now(UTC))}
            )
            run_id = run.id
        self.ctx.hub.notify(run_id)
        return run_id

    async def _worker(self, n: int, wake: asyncio.Event) -> None:
        while not self._stopping:
            try:
                run_id = await self.claim()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("project worker %s could not claim a run", n)
                await asyncio.sleep(1.0)
                continue
            if run_id is None:
                wake.clear()
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(wake.wait(), POLL_INTERVAL_S)
                continue
            token = run_id_var.set(run_id)
            try:
                await self.run(run_id)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.exception("project run %s ended with an unexpected error", run_id)
                await outcomes.failed(
                    self.ctx,
                    run_id,
                    {"code": "INTERNAL_ERROR", "message": f"{type(exc).__name__}: {exc}", "details": None},
                )
            finally:
                run_id_var.reset(token)

    # -- one run ---------------------------------------------------------------------------------------

    async def _environment(self, run: m.Run, manifest: Manifest) -> tuple[dict[str, str], list[str]]:
        ctx = self.ctx
        env = system_env()
        warnings: list[str] = []
        wanted = list(manifest.runtime.env)
        if wanted:
            async with ctx.db.session() as s:
                rows = await repo.get_secret_rows(s)
            by_env: dict[str, m.Secret] = {}
            for row in rows:
                by_env.setdefault(secret_env_name(row.name), row)
                by_env[row.name] = row
            for var in wanted:
                found = by_env.get(var) or by_env.get(secret_env_name(var))
                if found is None:
                    warnings.append(f"no secret is stored for the environment variable {var}")
                    continue
                env[var] = ctx.secret_box.decrypt(found.value_enc)
        default = ctx.models.aliases.get("default")
        env.update(
            {
                "ATLIQ_RUN_ID": run.id,
                "ATLIQ_AGENT": run.agent_id,
                "ATLIQ_MODEL_BASE_URL": default.base_url if default is not None else "",
                "ATLIQ_MODEL_API_KEY": default.api_key if default is not None else "",
            }
        )
        if ctx.settings.otel_endpoint:
            env["ATLIQ_OTEL_EXPORTER_OTLP_ENDPOINT"] = ctx.settings.otel_endpoint
            env["ATLIQ_OTEL_CAPTURE_CONTENT"] = "true" if ctx.settings.otel_capture_content else "false"
        env.update(egress.proxy_env(ctx.settings.egress_proxy_url, manifest.runtime.egress))
        return env, warnings

    async def run(self, run_id: str) -> None:
        ctx = self.ctx
        settings = ctx.settings
        storage = ctx.storage
        log_line = lambda text: storage.append_log(run_id, text)  # noqa: E731
        async with ctx.db.session() as s:
            run = await repo.get_run(s, run_id)
            agent = await repo.get_agent(s, run.agent_id, include_deleted=True) if run else None
            project = await s.get(m.Project, agent.project_id) if agent and agent.project_id else None
            pv = (
                await s.get(m.ProjectVersion, (project.id, run.project_version))
                if run and project and run.project_version
                else None
            )
            decisions = (
                await approvals_mod.decisions_for_resume(s, run)
                if run and run.state and "run_id" in run.state
                else []
            )
        if run is None:
            return
        if project is None or pv is None or pv.status != "ready":
            await outcomes.failed(
                ctx,
                run_id,
                {
                    "code": "PROJECT_NOT_READY",
                    "message": "the project version of this run is not available",
                    "details": None,
                },
            )
            return
        manifest = Manifest.model_validate(pv.manifest)
        root = storage.project_root(project.name, pv.version)
        python = venv_python(root)
        if not python.exists():
            await outcomes.failed(
                ctx,
                run_id,
                {
                    "code": "PROJECT_NOT_READY",
                    "message": "the project environment is missing: rebuild the version",
                    "details": None,
                },
            )
            return
        env, warnings = await self._environment(run, manifest)
        for w in warnings:
            log_line(f"[warning] {w}")
        limit_s = float(min(manifest.runtime.timeout_s, settings.project_timeout_s))
        limits = [
            "--manifest",
            "atliq.toml",
            "--memory-mb",
            str(settings.project_memory_mb),
            "--cpu-seconds",
            str(settings.project_timeout_s),
        ]
        args = [str(python), "-m", "atliq.runner", *limits]
        await egress.announce(settings.egress_proxy_url, run_id, manifest.runtime.egress)
        state = run.state if run.state and "run_id" in run.state else None
        recorder = RunRecorder(ctx, run, step_defs={})
        proc = RunnerProcess(args, cwd=root, env=env)
        self._active[run_id] = proc
        log_line(f"[platform] runner started for {run_id} (limit {limit_s:g}s)")
        terminal = False
        try:
            principal = run.principal or None
            proc.send(
                run_message(
                    run_id,
                    run.input,
                    principal,
                    dict(run.metadata_ or {}),
                    run.conversation_id,
                    state,
                    [d.model_dump(mode="json") for d in decisions] or None,
                )
            )
            async for kind, payload in proc.messages(limit_s):
                if kind == "stderr":
                    log_line(f"[stderr] {payload}")
                    continue
                if kind == "bad":
                    log_line(f"[platform] ignored a line that is not protocol: {payload[:200]}")
                    continue
                terminal = await self._handle(run, payload, recorder, log_line) or terminal
                if terminal:
                    break
            code = await proc.wait_exit()
            if not terminal:
                await recorder.close_open_steps(
                    "failed",
                    {
                        "code": "RUNNER_EXITED",
                        "message": f"the runner exited with code {code} during this step",
                    },
                )
                await self._runner_exited(run_id, code, storage.read_log(run_id, 20))
        except TimeoutError:
            proc.kill()
            log_line(f"[platform] the runner was killed after {limit_s:g}s")
            await recorder.close_open_steps(
                "failed", {"code": "RUN_TIMEOUT", "message": f"the run took longer than {limit_s:g}s"}
            )
            await outcomes.failed(
                ctx,
                run_id,
                {
                    "code": "RUN_TIMEOUT",
                    "message": f"the run took longer than {limit_s:g}s",
                    "details": {"limit_s": limit_s},
                },
                await self._last_state(run_id),
            )
        except asyncio.CancelledError:
            proc.kill()
            if not ctx.stopping:
                await outcomes.cancelled(ctx, run_id)
            raise
        finally:
            self._active.pop(run_id, None)
            proc.kill()
            proc.close()
            log_line(f"[platform] runner ended after {time.monotonic() - proc.started:.1f}s")

    async def _last_state(self, run_id: str) -> dict[str, Any] | None:
        async with self.ctx.db.session() as s:
            row = await repo.get_run(s, run_id)
        return row.state if row is not None and row.state and "run_id" in row.state else None

    async def _runner_exited(self, run_id: str, code: int, tail: list[str]) -> None:
        stderr = [ln for ln in tail if ln.startswith("[stderr]")][-5:]
        await outcomes.failed(
            self.ctx,
            run_id,
            {
                "code": "RUNNER_EXITED",
                "message": f"the runner exited with code {code} without finishing the run",
                "details": {"exit_code": code, "stderr": stderr},
            },
            await self._last_state(run_id),
        )

    async def _handle(self, run: m.Run, msg: Any, recorder: RunRecorder, log_line: Any) -> bool:
        """Apply one runner message. Returns whether it ended the run segment."""
        ctx = self.ctx
        run_id = run.id
        if isinstance(msg, ReadyMessage):
            log_line(f"[platform] runner ready (agent {msg.agent}, sdk {msg.sdk_version})")
        elif isinstance(msg, LogMessage):
            log_line(f"[{msg.level}] {msg.message}")
        elif isinstance(msg, EventMessage):
            try:
                await recorder.handle(event_from_dict(msg.event))
            except Exception:
                log.warning("run %s sent an event this platform cannot read", run_id)
        elif isinstance(msg, CheckpointMessage):
            await store_state(ctx.db, run_id, msg.state)
        elif isinstance(msg, PausedMessage):
            await recorder.close_open_steps("waiting")
            await outcomes.waiting(ctx, run_id, msg.state, msg.approvals)
            return True
        elif isinstance(msg, FinishedMessage):
            result = msg.result
            if result.get("status") in ("failed",):
                await outcomes.failed(
                    ctx,
                    run_id,
                    {
                        "code": "RUN_FAILED",
                        "message": str(result.get("error") or "the run failed"),
                        "details": None,
                    },
                )
            else:
                await outcomes.succeeded(
                    ctx,
                    run_id,
                    result.get("output"),
                    await self._last_state(run_id),
                    usage=_usage(result.get("usage")),
                    cost=result.get("cost"),
                    guardrails=[
                        g if isinstance(g, dict) else {"result": g} for g in (result.get("guardrails") or [])
                    ],
                )
            return True
        elif isinstance(msg, ErrorMessage):
            async with ctx.db.session() as s:
                row = await repo.get_run(s, run_id)
                cancel_requested = bool(row and row.cancel_requested)
            await recorder.close_open_steps("failed", {"code": msg.code, "message": msg.message})
            if msg.code == "CANCELLED" and cancel_requested:
                await outcomes.cancelled(ctx, run_id)
            else:
                await outcomes.failed(
                    ctx,
                    run_id,
                    {"code": msg.code, "message": msg.message, "details": {"retryable": msg.retryable}},
                    await self._last_state(run_id),
                )
            return True
        return False


def _usage(raw: Any) -> dict[str, int]:
    u = raw if isinstance(raw, dict) else {}
    return {
        "input_tokens": int(u.get("input_tokens", 0)),
        "output_tokens": int(u.get("output_tokens", 0)),
        "model_calls": int(u.get("model_calls", 0)),
        "tool_calls": int(u.get("tool_calls", 0)),
    }
