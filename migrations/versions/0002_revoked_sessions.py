"""Revoked console sessions: a logged-out session id stays refused until its token would have expired.

Revision ID: 0002
Revises: 0001
Create Date: 2026-02-02
"""

from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        CREATE TABLE revoked_sessions (
          sid         text PRIMARY KEY,
          expires_at  timestamptz NOT NULL,
          revoked_at  timestamptz NOT NULL DEFAULT now()
        )
        """
    )
    op.execute("CREATE INDEX revoked_sessions_expires_idx ON revoked_sessions (expires_at)")


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS revoked_sessions CASCADE")
