"""Alembic environment. The database URL is ``DATABASE_URL`` (SQLAlchemy form, psycopg driver)."""

from __future__ import annotations

import os
import re

from alembic import context
from sqlalchemy import engine_from_config, pool

config = context.config


def _url() -> str:
    explicit = config.get_main_option("sqlalchemy.url")
    raw = explicit or os.environ.get("DATABASE_URL", "")
    if not raw:
        raise RuntimeError("DATABASE_URL is not set")
    return re.sub(r"^postgresql(\+\w+)?://", "postgresql+psycopg://", raw)


def run_migrations_offline() -> None:
    context.configure(url=_url(), literal_binds=True, dialect_opts={"paramstyle": "named"})
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    section = config.get_section(config.config_ini_section) or {}
    section["sqlalchemy.url"] = _url()
    connectable = engine_from_config(section, prefix="sqlalchemy.", poolclass=pool.NullPool)
    with connectable.connect() as connection:
        context.configure(connection=connection)
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
