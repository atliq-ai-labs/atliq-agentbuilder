"""The scheduler: ``WORKERS`` asyncio tasks claim queued spec runs (``FOR UPDATE SKIP LOCKED``) and execute them.

Runs beyond the worker count wait in the queue. Nothing is held while a run waits for approval: the engine
returns, the state is stored and the worker moves on.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.platform.events import iso
from atliq_agentbuilder.telemetry.logging import run_id_var

if TYPE_CHECKING:
    from atliq_agentbuilder.platform.context import AppContext

log = logging.getLogger("atliq.scheduler")

POLL_INTERVAL_S = 0.5


class Scheduler:
    def __init__(self, ctx: AppContext) -> None:
        self.ctx = ctx
        self._tasks: list[asyncio.Task[None]] = []
        self._wakeups: list[asyncio.Event] = []
        self._stopping = False

    @property
    def running(self) -> bool:
        return bool(self._tasks)

    def start(self) -> None:
        for n in range(self.ctx.settings.workers):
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

    async def claim(self) -> str | None:
        """Claim the oldest queued spec run, mark it ``running`` and record the status event."""
        async with self.ctx.db.session() as s:
            run = await repo.claim_run(s, "spec")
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
                log.exception("worker %s could not claim a run", n)
                await asyncio.sleep(1.0)
                continue
            if run_id is None:
                wake.clear()
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(wake.wait(), POLL_INTERVAL_S)
                continue
            await self._run(run_id)

    async def _run(self, run_id: str) -> None:
        ctx = self.ctx
        token = run_id_var.set(run_id)
        task = asyncio.ensure_future(ctx.engine.execute(run_id))
        ctx.running[run_id] = task
        try:
            await task
        except asyncio.CancelledError:
            if task.cancelled() and not self._stopping:
                return  # cancelled through the API: the worker carries on
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
            raise
        except Exception:
            log.exception("run %s ended with an unexpected error", run_id)
        finally:
            ctx.running.pop(run_id, None)
            run_id_var.reset(token)
