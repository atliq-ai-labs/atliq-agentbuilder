"""Where projects live on disk, and the checks an uploaded archive must pass."""

from __future__ import annotations

import hashlib
import io
import shutil
import stat
import zipfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from atliq.agents.projects import Manifest
from atliq.errors import ConfigurationError

from atliq_agentbuilder.config import Settings
from atliq_agentbuilder.core.errors import too_large, validation

MAX_FILES = 20000
MAX_UNPACKED_FACTOR = 10  # an archive may not unpack to more than this many times the upload limit
SLUG_OK = r"^[a-z0-9-]{3,48}$"


@dataclass
class ArchiveInfo:
    manifest: Manifest
    prefix: str  # a single top-level directory that holds the project, or ""
    sha256: str


def _toml_manifest(text: str) -> Manifest:
    import tomllib

    try:
        raw = tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        raise validation(
            "atliq.toml is not valid TOML",
            [{"path": "atliq.toml", "message": str(exc)}],
            code="INVALID_MANIFEST",
        ) from exc
    from pydantic import ValidationError

    try:
        manifest = Manifest.model_validate(raw)
    except ValidationError as exc:
        details = [
            {"path": "atliq.toml:" + ".".join(str(p) for p in e["loc"]), "message": e["msg"]}
            for e in exc.errors()
        ]
        raise validation("atliq.toml is not valid", details, code="INVALID_MANIFEST") from exc
    if manifest.project.kind != "agent":
        raise validation(
            "Only agent projects can be hosted here",
            [{"path": "atliq.toml:project.kind", "message": "must be 'agent'"}],
            code="UNSUPPORTED_PROJECT_KIND",
        )
    return manifest


def inspect_archive(data: bytes, max_bytes: int) -> ArchiveInfo:
    """Check an upload: size, zip structure, unsafe entries, ``atliq.toml`` and ``requirements.lock``."""
    if len(data) > max_bytes:
        raise too_large(
            f"The archive is {len(data) / 1_048_576:.1f} MB, over the {max_bytes / 1_048_576:.0f} MB limit",
            "ARCHIVE_TOO_LARGE",
        )
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise validation(
            "The archive is not a valid zip file",
            [{"path": "archive", "message": "not a zip file"}],
            code="INVALID_ARCHIVE",
        ) from exc
    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_FILES:
            raise validation(
                f"The archive has more than {MAX_FILES} entries",
                [{"path": "archive", "message": "too many entries"}],
                code="INVALID_ARCHIVE",
            )
        total = 0
        names: list[str] = []
        for info in infos:
            name = info.filename.replace("\\", "/")
            posix = PurePosixPath(name)
            if posix.is_absolute() or ".." in posix.parts or (len(name) > 1 and name[1] == ":"):
                raise validation(
                    f"The archive has an unsafe path: {info.filename}",
                    [{"path": info.filename, "message": "path traversal"}],
                    code="UNSAFE_ARCHIVE",
                )
            mode = info.external_attr >> 16
            if stat.S_ISLNK(mode):
                raise validation(
                    f"The archive has a symbolic link: {info.filename}",
                    [{"path": info.filename, "message": "links are not allowed"}],
                    code="UNSAFE_ARCHIVE",
                )
            total += info.file_size
            names.append(name)
        if total > max_bytes * MAX_UNPACKED_FACTOR:
            raise too_large("The archive unpacks to too much data", "ARCHIVE_TOO_LARGE")
        prefix = _project_prefix(names)
        missing = [f for f in ("atliq.toml", "requirements.lock") if prefix + f not in names]
        if missing:
            raise validation(
                "The archive is not a deployable project: " + ", ".join(missing) + " missing",
                [{"path": f, "message": "missing from the archive"} for f in missing],
                code="INVALID_PROJECT",
            )
        manifest = _toml_manifest(zf.read(prefix + "atliq.toml").decode("utf-8", "replace"))
    return ArchiveInfo(manifest=manifest, prefix=prefix, sha256=hashlib.sha256(data).hexdigest())


def _project_prefix(names: list[str]) -> str:
    """``""`` when ``atliq.toml`` is at the root, ``"dir/"`` when the whole project sits in one directory."""
    if "atliq.toml" in names:
        return ""
    candidates = {n.split("/", 1)[0] for n in names if "/" in n}
    if len(candidates) == 1:
        top = next(iter(candidates)) + "/"
        if top + "atliq.toml" in names:
            return top
    return ""


class ProjectStorage:
    """``PROJECTS_DIR/<project>/<version>/`` holds the archive and the unpacked project with its ``.venv``."""

    def __init__(self, settings: Settings) -> None:
        self.root = Path(settings.projects_dir)

    def version_dir(self, name: str, version: int) -> Path:
        return self.root / name / str(version)

    def archive_path(self, name: str, version: int) -> Path:
        return self.version_dir(name, version) / "archive.zip"

    def project_root(self, name: str, version: int) -> Path:
        return self.version_dir(name, version) / "project"

    def run_log(self, run_id: str) -> Path:
        return self.root / "_logs" / f"{run_id}.log"

    def write_archive(self, name: str, version: int, data: bytes) -> Path:
        path = self.archive_path(name, version)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def unpack(self, name: str, version: int, prefix: str = "") -> Path:
        """Unpack the stored archive into a clean ``project/`` directory (entries cannot escape it)."""
        target = self.project_root(name, version)
        if target.exists():
            shutil.rmtree(target, ignore_errors=True)
        target.mkdir(parents=True, exist_ok=True)
        base = target.resolve()
        with zipfile.ZipFile(self.archive_path(name, version)) as zf:
            for info in zf.infolist():
                rel = info.filename.replace("\\", "/")
                if prefix:
                    if not rel.startswith(prefix):
                        continue
                    rel = rel[len(prefix) :]
                if not rel:
                    continue
                dest = (base / rel).resolve()
                if dest != base and base not in dest.parents:
                    raise ConfigurationError(f"unsafe path in archive: {info.filename}", "UNSAFE_ARCHIVE")
                if info.is_dir():
                    dest.mkdir(parents=True, exist_ok=True)
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(zf.read(info))
        return target

    def remove_version(self, name: str, version: int) -> None:
        shutil.rmtree(self.version_dir(name, version), ignore_errors=True)

    def read_log(self, run_id: str, tail: int | None = None) -> list[str]:
        path = self.run_log(run_id)
        if not path.is_file():
            return []
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        return lines[-tail:] if tail else lines

    def append_log(self, run_id: str, line: str) -> None:
        path = self.run_log(run_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8", newline="\n") as fh:
            fh.write(line.rstrip("\n") + "\n")
