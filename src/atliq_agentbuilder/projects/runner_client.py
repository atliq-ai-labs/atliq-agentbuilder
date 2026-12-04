"""Talks to a project runner process: newline-delimited JSON over its stdin and stdout (SDK runner protocol).

Subprocesses are started with ``subprocess.Popen`` and read by threads, because psycopg's async mode needs the
selector event loop on Windows and that loop cannot start asyncio subprocesses.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import subprocess
import threading
import time
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

from atliq.runner.protocol import CancelMessage, ProtocolError, RunMessage, decode, encode

log = logging.getLogger("atliq.runner")

#: Variables the interpreter needs; nothing else is inherited from the service.
SYSTEM_ENV = (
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
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
)


def system_env(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    env = os.environ if environ is None else environ
    keep = {n.upper() for n in SYSTEM_ENV}
    return {k: v for k, v in env.items() if k.upper() in keep}


def venv_python(root: Path) -> Path:
    scripts = root / ".venv" / ("Scripts" if os.name == "nt" else "bin")
    return scripts / ("python.exe" if os.name == "nt" else "python")


class RunnerProcess:
    """One runner process: a stream of decoded messages, stderr lines, and ``send`` / ``cancel`` / ``kill``."""

    def __init__(self, args: Sequence[str], *, cwd: Path, env: Mapping[str, str]) -> None:
        self._loop = asyncio.get_running_loop()
        self.proc = subprocess.Popen(
            list(args),
            cwd=str(cwd),
            env=dict(env),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        )
        self._queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()
        self._threads = [
            threading.Thread(target=self._pump, args=(self.proc.stdout, "out"), daemon=True),
            threading.Thread(target=self._pump, args=(self.proc.stderr, "err"), daemon=True),
        ]
        self._open = 2
        for t in self._threads:
            t.start()
        self.started = time.monotonic()

    def _pump(self, stream: Any, kind: str) -> None:
        try:
            for raw in iter(stream.readline, b""):
                self._loop.call_soon_threadsafe(
                    self._queue.put_nowait, (kind, raw.decode("utf-8", "replace"))
                )
        except (ValueError, OSError):
            pass
        finally:
            self._loop.call_soon_threadsafe(self._queue.put_nowait, ("eof", kind))

    def send(self, message: Any) -> None:
        assert self.proc.stdin is not None
        try:
            self.proc.stdin.write((encode(message) + "\n").encode("utf-8"))
            self.proc.stdin.flush()
        except (BrokenPipeError, OSError):
            pass  # the process already ended; the stream will report it

    def cancel(self) -> None:
        self.send(CancelMessage())

    def kill(self) -> None:
        with contextlib.suppress(Exception):
            self.proc.kill()

    @property
    def returncode(self) -> int | None:
        return self.proc.poll()

    async def messages(self, timeout_s: float | None = None) -> AsyncIterator[tuple[str, Any]]:
        """Yield ``("message", decoded)``, ``("stderr", line)`` and ``("bad", line)``; ends when both pipes close.
        Raises ``asyncio.TimeoutError`` once ``timeout_s`` seconds have passed since the process started."""
        while self._open > 0:
            remaining = None if timeout_s is None else timeout_s - (time.monotonic() - self.started)
            if remaining is not None and remaining <= 0:
                raise TimeoutError
            kind, payload = await asyncio.wait_for(self._queue.get(), remaining)
            if kind == "eof":
                self._open -= 1
                continue
            if kind == "err":
                yield "stderr", payload.rstrip("\n")
                continue
            line = payload.strip()
            if not line:
                continue
            try:
                yield "message", decode(line)
            except ProtocolError:
                yield "bad", line

    async def wait_exit(self, grace_s: float = 5.0) -> int:
        deadline = time.monotonic() + grace_s
        while self.proc.poll() is None:
            if time.monotonic() > deadline:
                self.kill()
                break
            await asyncio.sleep(0.02)
        return self.proc.wait()

    def close(self) -> None:
        for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            with contextlib.suppress(Exception):
                if stream is not None:
                    stream.close()


def run_message(
    run_id: str,
    input: Any,
    principal: dict[str, Any] | None,
    metadata: dict[str, Any],
    session_id: str | None,
    state: dict[str, Any] | None,
    decisions: list[dict[str, Any]] | None,
) -> RunMessage:
    return RunMessage(
        run_id=run_id,
        input=input,
        principal=principal or None,
        metadata=metadata,
        session_id=session_id,
        state=state,
        decisions=decisions,
    )


async def run_command(
    args: Sequence[str],
    *,
    cwd: Path,
    env: Mapping[str, str],
    on_line: Callable[[str], None],
    timeout_s: float,
) -> int:
    """Run a command, streaming its merged output line by line to ``on_line`` (called on the event loop)."""
    loop = asyncio.get_running_loop()

    def work() -> int:
        proc = subprocess.Popen(
            list(args),
            cwd=str(cwd),
            env=dict(env),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
        )
        timer = threading.Timer(timeout_s, proc.kill)
        timer.start()
        try:
            assert proc.stdout is not None
            for raw in iter(proc.stdout.readline, b""):
                loop.call_soon_threadsafe(on_line, raw.decode("utf-8", "replace").rstrip("\r\n"))
            return proc.wait()
        finally:
            timer.cancel()

    return await asyncio.to_thread(work)
