# Overview

Atliq AgentBuilder lets a team describe an agent as a workflow of typed steps (model calls, tool calls, branches and human
approvals), or write it as code with the Atliq SDK and upload it, run it durably and supervise what it did.

```text
 clients / atliq-sdk -- REST /v1 --+
 console at /  --------------------+--> atliq-agentbuilder (FastAPI, :8702) ---- Postgres 16
 (editor, runs, approvals,         |        |                |        |
  projects, export)                |        |                |        +--> language model (OpenAI-compatible, or the mock)
                                   |        |                +--> REST tools, MCP tool servers
                                   |        +--> project runners (sandboxed subprocesses, SDK runner protocol)
                                   |        +--> Atliq Enterprise RAG (knowledge tool)
                                   |        +--> approval webhook receiver, OTLP collector (both optional)
```

## What runs where

| Part | Role |
|---|---|
| **API** (`/v1`) | Agents, runs, approvals, tools, secrets, projects, conversations; server-sent events for a run. The generated reference is at `/docs` and `/openapi.json`. |
| **Scheduler** | `WORKERS` asyncio tasks claim queued runs with `SELECT ... FOR UPDATE SKIP LOCKED`. A run waiting for approval holds no worker. |
| **Engine** | The SDK's `Workflow`. The platform builds it from the live version of a spec with the registry's tools, the agent's guardrails, budget and approval policies, and the model aliases. |
| **Checkpointer** | Writes the SDK run state to `runs.state` after each model turn, tool call and step. |
| **Project supervisor** | Starts one SDK runner subprocess per run or resume of a code project, at most `PROJECT_WORKERS` at a time. |
| **Console** | A single-page app served at `/` from `src/atliq_agentbuilder/static`. |

## Two ways to define an agent

1. A **spec agent** is a versioned document (`docs/workflow-reference.md`). The YAML editor, the visual editor and the API
   all edit the same document; the visual editor stores only node positions in `spec.ui`. Saving creates the next version
   and makes it live at once.
2. A **code project** is an SDK Python project uploaded as a zip (`docs/projects.md`). The platform builds it and runs it
   like any other agent.

**Export** turns a spec agent into a code project that behaves the same: run with the mock model it produces the same
event stream as the platform does for that version (a golden test checks every example agent).

## What is stored

Everything is in Postgres: agents and versions, tools and encrypted secrets, runs with their steps, model calls, tool calls
and every event, approvals, conversations, projects and their build logs. The SDK keeps its budget ledger in
`atliq_budget_usage` in the same database. Archives and project environments live under `PROJECTS_DIR` (`/data/projects`);
the generated secrets key, when you do not provide one, is `/data/secrets.key`.

## Footprint

One container (768 MB, room for one or two project runners) and one Postgres. `make up` starts both with a mock model and,
with the `examples` profile, a small tools server.
