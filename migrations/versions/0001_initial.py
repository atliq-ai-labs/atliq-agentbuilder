"""Initial schema: agents, versions, tools, secrets, conversations, runs, approvals, projects and run events.

Revision ID: 0001
Revises:
Create Date: 2026-01-12
"""

from alembic import op

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None

STATEMENTS = [
    """
    CREATE TABLE agents (
      id           text PRIMARY KEY,
      name         text NOT NULL,
      description  text,
      live_version int  NOT NULL,
      source       text NOT NULL DEFAULT 'spec',
      project_id   text,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now(),
      deleted_at   timestamptz
    )
    """,
    """
    CREATE TABLE agent_versions (
      agent_id   text NOT NULL REFERENCES agents ON DELETE CASCADE,
      version    int  NOT NULL,
      definition jsonb NOT NULL,
      note       text,
      created_by text,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (agent_id, version)
    )
    """,
    """
    CREATE TABLE tools (
      id           text PRIMARY KEY,
      name         text NOT NULL UNIQUE,
      type         text NOT NULL,
      description  text,
      config       jsonb NOT NULL,
      input_schema jsonb,
      discovered   jsonb,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now()
    )
    """,
    """
    CREATE TABLE secrets (
      name       text PRIMARY KEY,
      value_enc  bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
    """,
    """
    CREATE TABLE conversations (
      id         text PRIMARY KEY,
      agent_id   text NOT NULL REFERENCES agents,
      created_at timestamptz NOT NULL DEFAULT now()
    )
    """,
    """
    CREATE TABLE messages (
      id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      conversation_id text NOT NULL REFERENCES conversations ON DELETE CASCADE,
      role            text NOT NULL,
      content         text NOT NULL,
      run_id          text,
      created_at      timestamptz NOT NULL DEFAULT now()
    )
    """,
    """
    CREATE TABLE runs (
      id                text PRIMARY KEY,
      agent_id          text NOT NULL REFERENCES agents,
      version           int  NOT NULL,
      status            text NOT NULL,
      input             jsonb NOT NULL,
      output            jsonb,
      error             jsonb,
      state             jsonb NOT NULL DEFAULT '{}',
      current_step      text,
      step_count        int  NOT NULL DEFAULT 0,
      conversation_id   text REFERENCES conversations,
      metadata          jsonb NOT NULL DEFAULT '{}',
      idempotency_key   text,
      cancel_requested  boolean NOT NULL DEFAULT false,
      prompt_tokens     int NOT NULL DEFAULT 0,
      completion_tokens int NOT NULL DEFAULT 0,
      llm_calls         int NOT NULL DEFAULT 0,
      tool_calls        int NOT NULL DEFAULT 0,
      active_ms         int NOT NULL DEFAULT 0,
      trace_id          text,
      principal         jsonb NOT NULL DEFAULT '{}',
      source            text NOT NULL DEFAULT 'spec',
      project_version   int,
      cost              numeric(12,6) NOT NULL DEFAULT 0,
      guardrail_results jsonb NOT NULL DEFAULT '[]',
      created_by        text,
      created_at        timestamptz NOT NULL DEFAULT now(),
      started_at        timestamptz,
      finished_at       timestamptz
    )
    """,
    "CREATE UNIQUE INDEX ux_runs_idem   ON runs (agent_id, idempotency_key) WHERE idempotency_key IS NOT NULL",
    "CREATE INDEX        ix_runs_status ON runs (status, created_at)",
    """
    CREATE TABLE run_steps (
      id             text PRIMARY KEY,
      run_id         text NOT NULL REFERENCES runs ON DELETE CASCADE,
      seq            int  NOT NULL,
      step_id        text NOT NULL,
      type           text NOT NULL,
      status         text NOT NULL,
      attempt        int  NOT NULL DEFAULT 1,
      rendered_input jsonb,
      output         jsonb,
      error          jsonb,
      started_at     timestamptz,
      finished_at    timestamptz,
      duration_ms    int
    )
    """,
    "CREATE INDEX ix_run_steps_run ON run_steps (run_id, seq)",
    """
    CREATE TABLE llm_calls (
      id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      run_id            text NOT NULL REFERENCES runs ON DELETE CASCADE,
      step_row_id       text NOT NULL REFERENCES run_steps ON DELETE CASCADE,
      model_alias       text NOT NULL,
      model             text,
      request           jsonb,
      response          jsonb,
      prompt_tokens     int,
      completion_tokens int,
      latency_ms        int,
      created_at        timestamptz NOT NULL DEFAULT now()
    )
    """,
    # idempotency_key: the key the engine derived for the call, shown in the run viewer.
    """
    CREATE TABLE tool_calls (
      id              text PRIMARY KEY,
      run_id          text NOT NULL REFERENCES runs ON DELETE CASCADE,
      step_row_id     text NOT NULL REFERENCES run_steps ON DELETE CASCADE,
      tool_name       text NOT NULL,
      tool_type       text NOT NULL,
      args            jsonb,
      result          jsonb,
      error           jsonb,
      attempts        int NOT NULL DEFAULT 1,
      latency_ms      int,
      idempotency_key text,
      created_at      timestamptz NOT NULL DEFAULT now()
    )
    """,
    """
    CREATE TABLE approvals (
      id                   text PRIMARY KEY,
      run_id               text NOT NULL REFERENCES runs ON DELETE CASCADE,
      step_id              text NOT NULL,
      kind                 text NOT NULL,
      status               text NOT NULL,
      title                text,
      summary              text,
      payload              jsonb,
      editable             jsonb,
      evidence             jsonb,
      approvals_required   int  NOT NULL DEFAULT 1,
      roles                jsonb NOT NULL DEFAULT '[]',
      separation_of_duties boolean NOT NULL DEFAULT false,
      decisions            jsonb NOT NULL DEFAULT '[]',
      decision_comment     text,
      decided_payload      jsonb,
      expires_at           timestamptz,
      created_at           timestamptz NOT NULL DEFAULT now(),
      decided_at           timestamptz
    )
    """,
    "CREATE INDEX ix_approvals_status ON approvals (status, created_at)",
    """
    CREATE TABLE projects (
      id            text PRIMARY KEY,
      name          text NOT NULL UNIQUE,
      description   text,
      live_version  int,
      created_at    timestamptz NOT NULL DEFAULT now(),
      updated_at    timestamptz NOT NULL DEFAULT now(),
      deleted_at    timestamptz
    )
    """,
    """
    CREATE TABLE project_versions (
      project_id    text NOT NULL REFERENCES projects ON DELETE CASCADE,
      version       int  NOT NULL,
      status        text NOT NULL,
      manifest      jsonb NOT NULL,
      archive_path  text NOT NULL,
      archive_sha256 text NOT NULL,
      build_log     text,
      error         text,
      created_by    text,
      created_at    timestamptz NOT NULL DEFAULT now(),
      built_at      timestamptz,
      PRIMARY KEY (project_id, version)
    )
    """,
    """
    CREATE TABLE run_events (
      id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      run_id     text NOT NULL REFERENCES runs ON DELETE CASCADE,
      seq        int  NOT NULL,
      type       text NOT NULL,
      data       jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (run_id, seq)
    )
    """,
]

TABLES = [
    "run_events",
    "project_versions",
    "projects",
    "approvals",
    "tool_calls",
    "llm_calls",
    "run_steps",
    "runs",
    "messages",
    "conversations",
    "secrets",
    "tools",
    "agent_versions",
    "agents",
]


def upgrade() -> None:
    for statement in STATEMENTS:
        op.execute(statement)


def downgrade() -> None:
    for table in TABLES:
        op.execute(f"DROP TABLE IF EXISTS {table} CASCADE")
