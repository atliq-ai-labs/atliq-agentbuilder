"""Write-only secrets: encrypted at rest, decrypted only to build a run's tools."""

from __future__ import annotations

import re
from datetime import UTC, datetime

from sqlalchemy import select

from atliq_agentbuilder.core.crypto import SecretBox
from atliq_agentbuilder.core.errors import not_found, validation
from atliq_agentbuilder.db import models as m
from atliq_agentbuilder.db import repositories as repo
from atliq_agentbuilder.db.session import Database

NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")


class SecretStore:
    def __init__(self, db: Database, box: SecretBox) -> None:
        self._db = db
        self._box = box

    async def put(self, name: str, value: str) -> m.Secret:
        if not NAME.match(name):
            raise validation(
                "The secret name is not valid",
                [
                    {
                        "path": "name",
                        "message": "a name like a variable: letters, digits and '_', not starting with a digit (at most 64)",
                    }
                ],
            )
        enc = self._box.encrypt(value)
        now = datetime.now(UTC)
        async with self._db.session() as s:
            row = await s.get(m.Secret, name)
            if row is None:
                row = m.Secret(name=name, value_enc=enc, created_at=now, updated_at=now)
                s.add(row)
            else:
                row.value_enc = enc
                row.updated_at = now
            await s.flush()
        return row

    async def list_rows(self) -> list[m.Secret]:
        async with self._db.session() as s:
            return await repo.get_secret_rows(s)

    async def delete(self, name: str) -> None:
        async with self._db.session() as s:
            row = await s.get(m.Secret, name)
            if row is None:
                raise not_found("SECRET_NOT_FOUND", f"No secret '{name}'")
            await s.delete(row)

    async def load(self, names: list[str]) -> dict[str, str]:
        """The decrypted values of ``names`` (names that do not exist are left out)."""
        if not names:
            return {}
        async with self._db.session() as s:
            rows = list((await s.execute(select(m.Secret).where(m.Secret.name.in_(names)))).scalars())
        return {r.name: self._box.decrypt(r.value_enc) for r in rows}

    async def all_values(self) -> list[str]:
        """Every secret value (used by the export guard to prove a project holds none of them)."""
        async with self._db.session() as s:
            rows = await repo.get_secret_rows(s)
        return [self._box.decrypt(r.value_enc) for r in rows]
