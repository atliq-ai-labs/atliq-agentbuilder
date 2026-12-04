"""The application context: settings and every long-lived service, started and stopped with the app."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import text

from atliq_agentbuilder.config import Settings
from atliq_agentbuilder.core.auth import LoginThrottle
from atliq_agentbuilder.core.crypto import SecretBox
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.db.session import Database
from atliq_agentbuilder.platform import approvals as approvals_mod
from atliq_agentbuilder.platform.engine_adapter import Engine
from atliq_agentbuilder.platform.events import EventHub, iso
from atliq_agentbuilder.platform.ledger import Ledger
from atliq_agentbuilder.platform.modelcfg import ModelsConfig, PlatformPriceTable, load_prices
from atliq_agentbuilder.platform.scheduler import Scheduler
from atliq_agentbuilder.platform.secrets_store import SecretStore
from atliq_agentbuilder.projects.builder import ProjectBuilder
from atliq_agentbuilder.projects.storage import ProjectStorage
from atliq_agentbuilder.projects.supervisor import ProjectSupervisor
from atliq_agentbuilder.telemetry.metrics import Metrics
from atliq_agentbuilder.telemetry.tracing import Telemetry

log = logging.getLogger("atliq.app")


class AppContext:
    def __init__(
        self, settings: Settings, *, span_exporter: Any | None = None, metric_reader: Any | None = None
    ) -> None:
        self.settings = settings
        self.db = Database(settings)
        self.secret_box = SecretBox.from_settings(settings)
        self.secrets = SecretStore(self.db, self.secret_box)
        self.login_throttle = LoginThrottle()
        self.hub = EventHub()
        self.models = ModelsConfig.load(settings)
        self.prices: PlatformPriceTable = load_prices(settings.prices_file)
        self.ledger = Ledger(settings)
        self.telemetry = Telemetry(settings, span_exporter=span_exporter, metric_reader=metric_reader)
        self.metrics = Metrics(self.telemetry.meter_provider)
        self.storage = ProjectStorage(settings)
        self.engine = Engine(self)
        self.scheduler = Scheduler(self)
        self.builder = ProjectBuilder(self)
        self.supervisor = ProjectSupervisor(self)
        self.running: dict[str, asyncio.Task[None]] = {}
        self.background: set[asyncio.Task[Any]] = set()
        self.stopping = False
        self._sweeper: asyncio.Task[None] | None = None

    async def start(self, *, workers: bool = True) -> None:
        """Create the SDK tables, recover interrupted runs and start the workers."""
        await self.ledger.ensure_schema()
        await self.recover()
        if workers:
            self.scheduler.start()
            self.supervisor.start()
            self._sweeper = asyncio.ensure_future(self._sweep_approvals())
            self.scheduler.wake()
            self.supervisor.wake()
        log.info(
            "started",
            extra={"workers": self.settings.workers, "project_workers": self.settings.project_workers},
        )

    async def stop(self) -> None:
        self.stopping = True
        if self._sweeper is not None:
            self._sweeper.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._sweeper
        await self.scheduler.stop()
        await self.supervisor.stop()
        for task in list(self.background):
            task.cancel()
        for task in list(self.background):
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        await self.builder.stop()
        await self.ledger.close()
        await self.db.dispose()
        self.telemetry.shutdown()

    async def recover(self) -> list[str]:
        """Re-queue every run that was ``running`` when the service stopped. The engine resumes from
        ``runs.state``: finished tool calls are not repeated and an interrupted one runs again with the same
        idempotency key."""
        async with self.db.session() as s:
            ids = await repo.requeue_running(s)
            if ids:
                now = iso(datetime.now(UTC))
                await s.execute(
                    text(
                        "UPDATE run_steps SET status = 'failed', finished_at = now(), "
                        "error = CAST(:err AS jsonb) WHERE run_id = ANY(:ids) AND status = 'running'"
                    ),
                    {
                        "ids": ids,
                        "err": '{"code": "INTERRUPTED", "message": "the service restarted during this step"}',
                    },
                )
                await s.execute(
                    text(
                        "UPDATE tool_calls SET error = CAST(:err AS jsonb) WHERE run_id = ANY(:ids) AND result IS NULL AND error IS NULL"
                    ),
                    {
                        "ids": ids,
                        "err": '{"code": "INTERRUPTED", "message": "the call did not finish before the restart"}',
                    },
                )
                for run_id in ids:
                    await repo.append_event(
                        s, run_id, "run.status", {"status": "queued", "recovered": True, "time": now}
                    )
        for run_id in ids:
            self.hub.notify(run_id)
        if ids:
            log.info("re-queued interrupted runs", extra={"count": len(ids)})
        return ids

    async def _sweep_approvals(self) -> None:
        while not self.stopping:
            try:
                await asyncio.sleep(self.settings.approval_sweep_interval_s)
                await approvals_mod.expire_due(self)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("approval expiry sweep failed")
