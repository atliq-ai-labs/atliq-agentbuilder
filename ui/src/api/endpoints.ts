import { call, callBlob, callWithStatus } from "./client";
import { setSessionHint } from "../lib/storage";
import type { Routes } from "./schema";
import type { Run } from "./types";

type Query<K extends keyof Routes> = Routes[K] extends { query?: infer Q } ? Q : never;

/** The API as plain async functions. Hooks live in `queries.ts`. */
export const api = {
  health: () => call("GET /health"),
  version: () => call("GET /v1/version"),

  me: () => call("GET /auth/me"),
  login: async (user: string, password: string) => {
    const session = await call("POST /auth/login", { body: { user, password } });
    setSessionHint(true);
    return session;
  },
  logout: async () => {
    setSessionHint(false);
    return call("POST /auth/logout");
  },

  models: () => call("GET /v1/models"),
  budgets: () => call("GET /v1/budgets"),

  agents: {
    list: (query?: Query<"GET /v1/agents">, signal?: AbortSignal) => call("GET /v1/agents", { query, signal }),
    get: (id: string) => call("GET /v1/agents/{agent_id}", { path: { agent_id: id } }),
    create: (document: Record<string, unknown>) => call("POST /v1/agents", { body: document }),
    update: (id: string, document: Record<string, unknown>, note?: string) =>
      call("PUT /v1/agents/{agent_id}", { path: { agent_id: id }, query: note ? { note } : undefined, body: document }),
    remove: (id: string) => call("DELETE /v1/agents/{agent_id}", { path: { agent_id: id } }),
    versions: (id: string) => call("GET /v1/agents/{agent_id}/versions", { path: { agent_id: id } }),
    version: (id: string, version: number) => call("GET /v1/agents/{agent_id}/versions/{version}", { path: { agent_id: id, version } }),
    rollback: (id: string, version: number) => call("POST /v1/agents/{agent_id}/rollback", { path: { agent_id: id }, body: { version } }),
    validate: (document: Record<string, unknown>, signal?: AbortSignal) => call("POST /v1/agents/validate", { body: document, signal }),
    exportZip: (id: string, options: { version?: number; includeRunSamples?: boolean } = {}) =>
      callBlob("POST /v1/agents/{agent_id}/export", {
        path: { agent_id: id },
        query: { version: options.version, include_run_samples: options.includeRunSamples ? true : undefined },
      }),
  },

  runs: {
    list: (query?: Query<"GET /v1/runs">, signal?: AbortSignal) => call("GET /v1/runs", { query, signal }),
    get: (id: string, signal?: AbortSignal) => call("GET /v1/runs/{run_id}", { path: { run_id: id }, signal }),
    steps: (id: string) => call("GET /v1/runs/{run_id}/steps", { path: { run_id: id } }),
    logs: (id: string, tail?: number) => call("GET /v1/runs/{run_id}/logs", { path: { run_id: id }, query: { tail } }),
    cancel: (id: string) => call("POST /v1/runs/{run_id}/cancel", { path: { run_id: id } }),
    resume: (id: string) => call("POST /v1/runs/{run_id}/resume", { path: { run_id: id } }),
    create: async (
      agentId: string,
      body: { input: unknown; principal?: { id: string; roles?: string[]; claims?: Record<string, unknown> } | null; metadata?: Record<string, unknown>; wait?: number },
      idempotencyKey?: string,
    ): Promise<Run> => {
      const { data } = await callWithStatus("POST /v1/agents/{agent_id}/runs", {
        path: { agent_id: agentId },
        body,
        headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
      });
      return data;
    },
  },

  approvals: {
    list: (query?: Query<"GET /v1/approvals">, signal?: AbortSignal) => call("GET /v1/approvals", { query, signal }),
    get: (id: string) => call("GET /v1/approvals/{approval_id}", { path: { approval_id: id } }),
    decide: (id: string, body: { decision: "approve" | "edit" | "reject"; comment?: string | null; edits?: Record<string, unknown> | null }) =>
      call("POST /v1/approvals/{approval_id}/decision", { path: { approval_id: id }, body }),
  },

  tools: {
    list: (query?: Query<"GET /v1/tools">) => call("GET /v1/tools", { query }),
    get: (name: string) => call("GET /v1/tools/{name}", { path: { name } }),
    create: (body: Routes["POST /v1/tools"]["body"]) => call("POST /v1/tools", { body }),
    update: (name: string, body: Routes["PUT /v1/tools/{name}"]["body"]) => call("PUT /v1/tools/{name}", { path: { name }, body }),
    remove: (name: string) => call("DELETE /v1/tools/{name}", { path: { name } }),
    test: (name: string, args: Record<string, unknown>, tool?: string | null) =>
      call("POST /v1/tools/{name}/test", { path: { name }, body: { args, tool: tool ?? undefined } }),
    refresh: (name: string) => call("POST /v1/tools/{name}/refresh", { path: { name } }),
  },

  secrets: {
    list: () => call("GET /v1/secrets"),
    put: (name: string, value: string) => call("PUT /v1/secrets/{name}", { path: { name }, body: { value } }),
    remove: (name: string) => call("DELETE /v1/secrets/{name}", { path: { name } }),
  },

  projects: {
    list: (query?: Query<"GET /v1/projects">) => call("GET /v1/projects", { query }),
    get: (id: string) => call("GET /v1/projects/{project_id}", { path: { project_id: id } }),
    remove: (id: string) => call("DELETE /v1/projects/{project_id}", { path: { project_id: id } }),
    versions: (id: string) => call("GET /v1/projects/{project_id}/versions", { path: { project_id: id } }),
    version: (id: string, version: number) => call("GET /v1/projects/{project_id}/versions/{version}", { path: { project_id: id, version } }),
    rollback: (id: string, version: number) => call("POST /v1/projects/{project_id}/rollback", { path: { project_id: id }, body: { version } }),
    upload: (file: File, name?: string) => {
      const form = new FormData();
      form.set("archive", file, file.name);
      if (name) form.set("name", name);
      return call("POST /v1/projects", { body: form });
    },
  },

  conversations: {
    create: (agentId: string) => call("POST /v1/conversations", { body: { agent_id: agentId } }),
    get: (id: string) => call("GET /v1/conversations/{conversation_id}", { path: { conversation_id: id } }),
  },
};
