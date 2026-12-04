// The offline mock API: a Fetch-style handler `(Request) => Response` that implements the routes of the service
// contract over in-memory data. The dev server mounts it (`npm run dev:mock`) and tests install it as `fetch`.
import { parse as parseYaml } from "yaml";
import type { Page, Project, ProjectVersion, Tool } from "../api/types";
import { validateSpec } from "../spec/validate";
import { asRecord } from "../spec/types";
import { exportFiles } from "../spec/exportFiles";
import { createZip } from "../lib/zip";
import { MockDb, paginate, type AgentRow, type MockOptions, type ProjectRow, type RunRow } from "./db";
import { ApprovalProblem, createRunRow, decideApproval, mockToolResult, startLiveRun } from "./engine";
import { seedMock } from "./seed";

export class ApiProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

interface Ctx {
  request: Request;
  params: string[];
  query: URLSearchParams;
  actor: { name: string; roles: string[] };
  body: unknown;
  rawBody: string;
}

type Handler = (ctx: Ctx) => Promise<Response> | Response;
interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
  public?: boolean;
}

const JSON_HEADERS = { "Content-Type": "application/json" };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function problem(error: ApiProblem, requestId: string): Response {
  return json(error.status, { error: { code: error.code, message: error.message, request_id: requestId, ...(error.details ? { details: error.details } : {}) } });
}

function parseLimit(query: URLSearchParams): number {
  const n = Number(query.get("limit") ?? 50);
  if (!Number.isFinite(n) || n < 1 || n > 200) throw new ApiProblem(422, "VALIDATION_ERROR", "limit must be between 1 and 200", [{ path: "limit", message: "must be between 1 and 200" }]);
  return n;
}

export interface MockApi {
  db: MockDb;
  handle: (request: Request) => Promise<Response>;
  /** Resolves once the seeded history exists. */
  ready: Promise<void>;
  dispose: () => void;
}

export function createMockApi(options: MockOptions = {}): MockApi {
  const db = new MockDb(options);
  const ready = seedMock(db);
  const routes: Route[] = [];
  const route = (method: string, path: string, handler: Handler, opts: { public?: boolean } = {}) => {
    const pattern = new RegExp(`^${path.replace(/\{[a-z_]+\}/g, "([^/]+)")}$`);
    routes.push({ method, pattern, handler, public: opts.public });
  };

  const sessionOf = (request: Request): { name: string; roles: string[] } | null => {
    const cookie = request.headers.get("cookie") ?? "";
    const m = /(?:^|;\s*)atliq_session=([^;]+)/.exec(cookie);
    if (m && db.sessions.has(m[1] as string)) {
      return { name: db.credentials.user, roles: db.defaultSession?.roles ?? ["ops", "finance_lead"] };
    }
    if (!db.options.requireAuth && db.defaultSession) return { name: db.defaultSession.user, roles: db.defaultSession.roles };
    return null;
  };

  const getAgent = (id: string): AgentRow => {
    const row = db.agents.get(id);
    if (!row || row.deleted) throw new ApiProblem(404, "AGENT_NOT_FOUND", `No agent '${id}'`);
    return row;
  };
  const requireSpec = (row: AgentRow): void => {
    if (row.source !== "spec") throw new ApiProblem(409, "NOT_A_SPEC_AGENT", `Agent '${row.id}' is a code project; spec operations are not available`);
  };
  const documentOf = (ctx: Ctx): Record<string, unknown> => {
    const type = ctx.request.headers.get("content-type") ?? "";
    let doc: unknown;
    try {
      doc = type.includes("yaml") ? parseYaml(ctx.rawBody) : ctx.body;
    } catch (e) {
      throw new ApiProblem(422, "VALIDATION_ERROR", "The document is not valid YAML", [{ path: "<document>", message: e instanceof Error ? e.message : "parse error" }]);
    }
    const rec = asRecord(doc);
    if (!rec) throw new ApiProblem(422, "VALIDATION_ERROR", "The document must be a mapping", [{ path: "<document>", message: "the spec must be a mapping" }]);
    return rec;
  };
  const failOnErrors = (doc: Record<string, unknown>): void => {
    const errors = validateSpec(doc, { knownTools: db.toolNames() }).filter((i) => i.severity === "error");
    if (errors.length) {
      const connector = errors.find((e) => e.code === "CONNECTOR_NOT_AVAILABLE");
      throw new ApiProblem(422, connector ? "CONNECTOR_NOT_AVAILABLE" : "VALIDATION_ERROR", connector ? connector.message : `The document has ${errors.length} error${errors.length === 1 ? "" : "s"}`, errors.map((e) => ({ path: e.path, message: e.message })));
    }
  };

  // ------------------------------------------------------------------------------- system and session
  route("GET", "/health", () => json(200, { status: "ok", version: "1.0.0" }), { public: true });
  route("GET", "/v1/version", () => json(200, { version: "1.0.0", sdk_version: "1.0.0", mcp_revisions: ["2026-07-28", "2025-11-25"], llm_mode: "mock" }));
  route(
    "POST",
    "/auth/login",
    (ctx) => {
      const body = asRecord(ctx.body) ?? {};
      if (body.user !== db.credentials.user || body.password !== db.credentials.password) throw new ApiProblem(401, "UNAUTHORIZED", "Wrong user or password");
      const token = db.newId("ses");
      db.sessions.add(token);
      return json(200, { user: db.credentials.user, roles: db.defaultSession?.roles ?? ["ops", "finance_lead"] }, { "Set-Cookie": `atliq_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200` });
    },
    { public: true },
  );
  route(
    "POST",
    "/auth/logout",
    (ctx) => {
      const m = /(?:^|;\s*)atliq_session=([^;]+)/.exec(ctx.request.headers.get("cookie") ?? "");
      if (m) db.sessions.delete(m[1] as string);
      return new Response(null, { status: 204, headers: { "Set-Cookie": "atliq_session=; Path=/; Max-Age=0" } });
    },
    { public: true },
  );
  route("GET", "/auth/me", (ctx) => json(200, { user: ctx.actor.name, roles: ctx.actor.roles }));
  route("GET", "/v1/models", () => json(200, { data: db.models, next_cursor: null }));
  route("GET", "/v1/budgets", () => json(200, { data: db.budgets, next_cursor: null }));

  // ------------------------------------------------------------------------------------------ agents
  route("GET", "/v1/agents", (ctx) => {
    const limit = parseLimit(ctx.query);
    const rows = db.liveAgents().sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    const page = paginate(rows, limit, ctx.query.get("cursor"));
    return json(200, { data: page.data.map((r) => db.agentRecord(r, false)), next_cursor: page.next_cursor });
  });
  route("POST", "/v1/agents/validate", (ctx) => {
    const issues = validateSpec(documentOf(ctx), { knownTools: db.toolNames() });
    const pick = (sev: string) => issues.filter((i) => i.severity === sev).map((i) => ({ path: i.path, message: i.message, code: i.code ?? null }));
    const errors = pick("error");
    return json(200, { valid: errors.length === 0, errors, warnings: pick("warning") });
  });
  route("POST", "/v1/agents", (ctx) => {
    const doc = documentOf(ctx);
    failOnErrors(doc);
    const meta = asRecord(doc.metadata) as { id: string; name: string; description?: string };
    const existing = db.agents.get(meta.id);
    if (existing && !existing.deleted) throw new ApiProblem(409, "AGENT_EXISTS", `An agent '${meta.id}' already exists`);
    const now = db.iso();
    const row: AgentRow = {
      id: meta.id,
      name: meta.name,
      description: meta.description ?? null,
      source: "spec",
      project_id: null,
      live_version: 1,
      versions: [{ agent_id: meta.id, version: 1, definition: doc, note: ctx.query.get("note"), created_by: ctx.actor.name, created_at: now }],
      created_at: now,
      updated_at: now,
      deleted: false,
    };
    db.agents.set(meta.id, row);
    return json(201, db.agentRecord(row, true));
  });
  route("GET", "/v1/agents/{agent_id}", (ctx) => json(200, db.agentRecord(getAgent(ctx.params[0] as string), true)));
  route("PUT", "/v1/agents/{agent_id}", (ctx) => {
    const row = getAgent(ctx.params[0] as string);
    requireSpec(row);
    const doc = documentOf(ctx);
    failOnErrors(doc);
    const meta = asRecord(doc.metadata) as { id: string; name: string; description?: string };
    if (meta.id !== row.id) throw new ApiProblem(422, "VALIDATION_ERROR", "metadata.id must match the agent", [{ path: "metadata.id", message: `must be '${row.id}'` }]);
    const version = (row.versions[row.versions.length - 1]?.version ?? 0) + 1;
    const now = db.iso();
    row.versions.push({ agent_id: row.id, version, definition: doc, note: ctx.query.get("note"), created_by: ctx.actor.name, created_at: now });
    row.live_version = version;
    row.name = meta.name;
    row.description = meta.description ?? null;
    row.updated_at = now;
    return json(200, db.agentRecord(row, true));
  });
  route("DELETE", "/v1/agents/{agent_id}", (ctx) => {
    const row = getAgent(ctx.params[0] as string);
    row.deleted = true;
    return new Response(null, { status: 204 });
  });
  route("GET", "/v1/agents/{agent_id}/versions", (ctx) => {
    const row = getAgent(ctx.params[0] as string);
    requireSpec(row);
    const data = [...row.versions].reverse().map((v) => ({ ...v, live: v.version === row.live_version }));
    return json(200, { data, next_cursor: null });
  });
  route("GET", "/v1/agents/{agent_id}/versions/{version}", (ctx) => {
    const row = getAgent(ctx.params[0] as string);
    const v = row.versions.find((x) => x.version === Number(ctx.params[1]));
    if (!v) throw new ApiProblem(404, "VERSION_NOT_FOUND", `No version ${ctx.params[1]}`);
    return json(200, { ...v, live: v.version === row.live_version });
  });
  route("POST", "/v1/agents/{agent_id}/rollback", (ctx) => {
    const row = getAgent(ctx.params[0] as string);
    requireSpec(row);
    const target = row.versions.find((x) => x.version === Number(asRecord(ctx.body)?.version));
    if (!target) throw new ApiProblem(404, "VERSION_NOT_FOUND", "That version does not exist");
    const version = (row.versions[row.versions.length - 1]?.version ?? 0) + 1;
    const now = db.iso();
    row.versions.push({ agent_id: row.id, version, definition: JSON.parse(JSON.stringify(target.definition)), note: `Rollback to version ${target.version}`, created_by: ctx.actor.name, created_at: now });
    row.live_version = version;
    row.updated_at = now;
    return json(200, db.agentRecord(row, true));
  });
  route("POST", "/v1/agents/{agent_id}/export", (ctx) => {
    const row = getAgent(ctx.params[0] as string);
    requireSpec(row);
    const versionNo = Number(ctx.query.get("version") ?? row.live_version);
    const v = row.versions.find((x) => x.version === versionNo);
    if (!v) throw new ApiProblem(404, "VERSION_NOT_FOUND", `No version ${versionNo}`);
    const include = ctx.query.get("include_run_samples") === "true";
    const samples = include ? [...db.runs.values()].filter((r) => r.agent_id === row.id && r.status === "succeeded").slice(0, 20).map((r) => r.input) : [];
    const forwarding = [...db.tools.values()].filter((t) => asRecord(t.config)?.forward_principal === true).map((t) => t.name);
    const files = exportFiles(v.definition, { includeSamples: include, samples, forwardingTools: forwarding, yamlText: JSON.stringify(v.definition, null, 2) });
    const bytes = createZip(files.map((f) => ({ path: f.path, content: f.content })));
    return new Response(bytes as unknown as BodyInit, { status: 200, headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${row.id}-v${versionNo}.zip"` } });
  });
  route("POST", "/v1/agents/{agent_id}/runs", async (ctx) => {
    const row = getAgent(ctx.params[0] as string);
    const body = asRecord(ctx.body) ?? {};
    if (!("input" in body)) throw new ApiProblem(422, "VALIDATION_ERROR", "input is required", [{ path: "input", message: "Field required" }]);
    const key = ctx.request.headers.get("idempotency-key");
    if (key) {
      const prior = db.idempotency.get(`${row.id}:${key}`);
      const run = prior ? db.runs.get(prior) : undefined;
      if (run) return json(200, publicRun(run));
    }
    const doc = row.versions.find((v) => v.version === row.live_version)?.definition;
    const schema = asRecord(asRecord(asRecord(doc)?.spec)?.input_schema);
    if (schema && Array.isArray(schema.required)) {
      const input = asRecord(body.input) ?? {};
      const missing = (schema.required as string[]).filter((k) => input[k] === undefined || input[k] === "");
      if (missing.length) throw new ApiProblem(422, "VALIDATION_ERROR", "The input does not match the agent's input schema", missing.map((k) => ({ path: `input.${k}`, message: "Field required" })));
    }
    const principalIn = asRecord(body.principal);
    const principal = principalIn && typeof principalIn.id === "string" ? { id: principalIn.id, roles: (principalIn.roles as string[]) ?? [], claims: (principalIn.claims as Record<string, unknown>) ?? {} } : { id: ctx.actor.name, roles: [], claims: {} };
    const run = createRunRow(db, row.id, row.live_version, row.source, body.input, { principal, metadata: asRecord(body.metadata) ?? {}, createdBy: ctx.actor.name, conversationId: (body.conversation_id as string | undefined) ?? null });
    if (key) db.idempotency.set(`${row.id}:${key}`, run.id);
    startLiveRun(db, run);
    const wait = Math.min(30, Math.max(0, Number(body.wait ?? 0)));
    if (wait > 0) {
      const until = Date.now() + wait * 1000;
      while (Date.now() < until && ["queued", "running"].includes(run.status)) await new Promise((r) => setTimeout(r, 25));
      if (!["queued", "running"].includes(run.status)) return json(200, publicRun(run));
    }
    return json(202, publicRun(run));
  });

  // -------------------------------------------------------------------------------------------- runs
  const getRun = (id: string) => {
    const run = db.runs.get(id);
    if (!run) throw new ApiProblem(404, "RUN_NOT_FOUND", `No run '${id}'`);
    return run;
  };
  route("GET", "/v1/runs", (ctx) => {
    const limit = parseLimit(ctx.query);
    const statuses = ctx.query.get("status")?.split(",").filter(Boolean) ?? [];
    const bad = statuses.filter((s) => !["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled"].includes(s));
    if (bad.length) throw new ApiProblem(422, "VALIDATION_ERROR", "Unknown status", [{ path: "status", message: `unknown status ${bad.join(", ")}` }]);
    const agent = ctx.query.get("agent_id");
    const after = ctx.query.get("created_after");
    const q = ctx.query.get("q")?.toLowerCase();
    let rows = db.runOrder.map((id) => db.runs.get(id)!).filter(Boolean);
    if (agent) rows = rows.filter((r) => r.agent_id === agent);
    if (statuses.length) rows = rows.filter((r) => statuses.includes(r.status));
    if (after) rows = rows.filter((r) => Date.parse(r.created_at) > Date.parse(after));
    if (q) rows = rows.filter((r) => r.id.toLowerCase().includes(q));
    rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const page = paginate(rows, limit, ctx.query.get("cursor"));
    return json(200, { data: page.data.map(publicRun), next_cursor: page.next_cursor });
  });
  route("GET", "/v1/runs/{run_id}", (ctx) => json(200, publicRun(getRun(ctx.params[0] as string))));
  route("GET", "/v1/runs/{run_id}/steps", (ctx) => {
    const run = getRun(ctx.params[0] as string);
    return json(200, { data: db.steps.get(run.id) ?? [], next_cursor: null });
  });
  route("GET", "/v1/runs/{run_id}/logs", (ctx) => {
    const run = getRun(ctx.params[0] as string);
    const tail = Number(ctx.query.get("tail") ?? 0);
    const lines = db.logs.get(run.id) ?? [];
    return json(200, { lines: tail > 0 ? lines.slice(-tail) : lines, status: run.status });
  });
  route("POST", "/v1/runs/{run_id}/cancel", (ctx) => {
    const run = getRun(ctx.params[0] as string);
    if (["succeeded", "failed", "cancelled"].includes(run.status)) throw new ApiProblem(409, "RUN_FINISHED", `The run is already ${run.status}`);
    run.cancel_requested = true;
    const finishNow = () => {
      if (["succeeded", "failed", "cancelled"].includes(run.status)) return;
      run.status = "cancelled";
      run.finished_at = db.iso();
      run.cont = null;
      for (const a of db.approvals.values()) if (a.run_id === run.id && a.status === "pending") a.status = "expired";
      for (const s of db.steps.get(run.id) ?? []) if (s.status === "running" || s.status === "waiting") s.status = "failed";
      db.emit(run.id, "run.status", { status: "cancelled" });
    };
    if (run.status === "queued" || run.status === "waiting_approval") finishNow();
    else setTimeout(finishNow, 400 * Math.max(0.1, db.options.speed));
    return json(200, publicRun(run));
  });
  route("POST", "/v1/runs/{run_id}/resume", (ctx) => {
    const run = getRun(ctx.params[0] as string);
    if (run.source !== "project" || run.status !== "failed" || !run.cont) throw new ApiProblem(409, "NOT_RESUMABLE", "Only a failed project run with a stored state can be resumed");
    run.status = "queued";
    run.error = null;
    run.finished_at = null;
    db.emit(run.id, "run.status", { status: "queued", resumed: true });
    startLiveRun(db, run);
    return json(200, publicRun(run));
  });
  route("GET", "/v1/runs/{run_id}/events", (ctx) => {
    const run = getRun(ctx.params[0] as string);
    const last = Number(ctx.request.headers.get("last-event-id") ?? 0) || 0;
    return sseResponse(db, run.id, last, ctx.request.signal);
  });

  // ---------------------------------------------------------------------------------------- approvals
  route("GET", "/v1/approvals", (ctx) => {
    const limit = parseLimit(ctx.query);
    const status = ctx.query.get("status");
    const agent = ctx.query.get("agent_id");
    const runId = ctx.query.get("run_id");
    let rows = db.approvalOrder.map((id) => db.approvals.get(id)!).filter(Boolean);
    if (status) rows = rows.filter((a) => a.status === status);
    if (agent) rows = rows.filter((a) => a.agent_id === agent);
    if (runId) rows = rows.filter((a) => a.run_id === runId);
    rows = [...rows].sort((a, b) => (status === "pending" ? a.created_at.localeCompare(b.created_at) : b.created_at.localeCompare(a.created_at)));
    const page = paginate(rows, limit, ctx.query.get("cursor"));
    return json(200, { data: page.data, next_cursor: page.next_cursor });
  });
  const getApproval = (id: string) => {
    const a = db.approvals.get(id);
    if (!a) throw new ApiProblem(404, "APPROVAL_NOT_FOUND", `No approval '${id}'`);
    return a;
  };
  route("GET", "/v1/approvals/{approval_id}", (ctx) => json(200, getApproval(ctx.params[0] as string)));
  route("POST", "/v1/approvals/{approval_id}/decision", (ctx) => {
    const a = getApproval(ctx.params[0] as string);
    const body = asRecord(ctx.body) ?? {};
    if (!["approve", "edit", "reject"].includes(String(body.decision))) throw new ApiProblem(422, "VALIDATION_ERROR", "decision must be approve, edit or reject", [{ path: "decision", message: "must be approve, edit or reject" }]);
    try {
      decideApproval(db, a, ctx.actor, { decision: body.decision as "approve", comment: (body.comment as string | null | undefined) ?? null, edits: (body.edits as Record<string, unknown> | null | undefined) ?? null });
    } catch (e) {
      if (e instanceof ApprovalProblem) throw new ApiProblem(e.status, e.code, e.message, e.details);
      throw e;
    }
    return json(200, a);
  });

  // ------------------------------------------------------------------------------------------- tools
  const getTool = (name: string): Tool => {
    const t = db.tools.get(name);
    if (!t) throw new ApiProblem(404, "TOOL_NOT_FOUND", `No tool '${name}'`);
    return t;
  };
  const validateTool = (body: Record<string, unknown>, existingName?: string): { name: string; type: Tool["type"]; config: Record<string, unknown> } => {
    const details: { path: string; message: string }[] = [];
    const name = (existingName ?? body.name) as string | undefined;
    const type = body.type as Tool["type"] | undefined;
    const config = asRecord(body.config) ?? {};
    if (!name || !/^[A-Za-z][A-Za-z0-9_.-]{1,63}$/.test(name)) details.push({ path: "name", message: "use letters, digits, underscores and hyphens (2 to 64 characters, starting with a letter)" });
    if (!type || !["rest", "mcp", "knowledge"].includes(type)) details.push({ path: "type", message: "must be rest, mcp or knowledge" });
    if (type === "rest") {
      if (typeof config.url !== "string" || !config.url) details.push({ path: "config.url", message: "Field required" });
      if (config.method && !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(String(config.method))) details.push({ path: "config.method", message: "must be GET, POST, PUT, PATCH or DELETE" });
    }
    if (type === "mcp" && (typeof config.url !== "string" || !config.url)) details.push({ path: "config.url", message: "Field required" });
    if (type === "knowledge") {
      for (const k of ["base_url", "api_key_secret", "collection"]) if (typeof config[k] !== "string" || !config[k]) details.push({ path: `config.${k}`, message: "Field required" });
      if (config.forward_principal === true) details.push({ path: "config.forward_principal", message: "knowledge tools do not forward the principal" });
    }
    if (config.timeout_s !== undefined && (typeof config.timeout_s !== "number" || config.timeout_s <= 0)) details.push({ path: "config.timeout_s", message: "must be greater than 0" });
    if (details.length) throw new ApiProblem(422, "VALIDATION_ERROR", "The tool configuration is not valid", details);
    return { name: name as string, type: type as Tool["type"], config };
  };
  route("GET", "/v1/tools", (ctx) => {
    const limit = parseLimit(ctx.query);
    const rows = [...db.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
    const page = paginate(rows, limit, ctx.query.get("cursor"));
    return json(200, { data: page.data, next_cursor: page.next_cursor });
  });
  route("POST", "/v1/tools", (ctx) => {
    const body = asRecord(ctx.body) ?? {};
    const v = validateTool(body);
    if (db.tools.has(v.name)) throw new ApiProblem(409, "TOOL_EXISTS", `A tool named '${v.name}' already exists`);
    const at = db.now();
    const tool: Tool = { id: db.newId("tool", at), name: v.name, type: v.type, description: (body.description as string | null) ?? null, config: v.config, input_schema: (body.input_schema as Record<string, unknown> | null) ?? null, discovered: v.type === "mcp" ? [{ name: "ping", description: "Health check", input_schema: { type: "object", properties: {} } }] : null, created_at: db.iso(at), updated_at: db.iso(at) };
    db.tools.set(tool.name, tool);
    return json(201, tool);
  });
  route("GET", "/v1/tools/{name}", (ctx) => json(200, getTool(decodeURIComponent(ctx.params[0] as string))));
  route("PUT", "/v1/tools/{name}", (ctx) => {
    const tool = getTool(decodeURIComponent(ctx.params[0] as string));
    const body = asRecord(ctx.body) ?? {};
    const v = validateTool({ ...body, type: body.type ?? tool.type }, tool.name);
    tool.config = v.config;
    tool.type = v.type;
    tool.description = (body.description as string | null) ?? null;
    tool.input_schema = (body.input_schema as Record<string, unknown> | null) ?? null;
    tool.updated_at = db.iso();
    return json(200, tool);
  });
  route("DELETE", "/v1/tools/{name}", (ctx) => {
    const tool = getTool(decodeURIComponent(ctx.params[0] as string));
    const users = db.liveAgents().filter((a) => a.versions.some((v) => v.version === a.live_version && JSON.stringify(v.definition).includes(`"${tool.name}"`)));
    if (users.length) throw new ApiProblem(409, "TOOL_IN_USE", `Tool '${tool.name}' is used by ${users.map((u) => u.id).join(", ")}`);
    db.tools.delete(tool.name);
    return new Response(null, { status: 204 });
  });
  route("POST", "/v1/tools/{name}/test", async (ctx) => {
    const tool = getTool(decodeURIComponent(ctx.params[0] as string));
    const args = asRecord(asRecord(ctx.body)?.args) ?? {};
    await new Promise((r) => setTimeout(r, 120 * db.options.speed));
    if (args.fail === true) return json(200, { ok: false, error: "503 Service Unavailable from the upstream service", latency_ms: 118, attempts: 3 });
    const target = (asRecord(ctx.body)?.tool as string | undefined) ?? tool.name;
    return json(200, { ok: true, result: mockToolResult(db, target, args, tool.id), latency_ms: 84 + Math.floor(db.rng() * 200), attempts: 1 });
  });
  route("POST", "/v1/tools/{name}/refresh", (ctx) => {
    const tool = getTool(decodeURIComponent(ctx.params[0] as string));
    if (tool.type !== "mcp") throw new ApiProblem(422, "VALIDATION_ERROR", "Only MCP tools can be refreshed", [{ path: "type", message: "not an MCP tool" }]);
    const found = Array.isArray(tool.discovered) ? [...tool.discovered] : [];
    if (!found.some((d) => asRecord(d)?.name === "transfer_stock")) found.push({ name: "transfer_stock", description: "Move units between locations", input_schema: { type: "object", required: ["sku", "from", "to"], properties: { sku: { type: "string" }, from: { type: "string" }, to: { type: "string" } } } });
    tool.discovered = found;
    tool.updated_at = db.iso();
    return json(200, tool);
  });

  // ----------------------------------------------------------------------------------------- secrets
  route("GET", "/v1/secrets", () => json(200, { data: [...db.secrets.values()].map((s) => s.info).sort((a, b) => a.name.localeCompare(b.name)), next_cursor: null }));
  route("PUT", "/v1/secrets/{name}", (ctx) => {
    const name = decodeURIComponent(ctx.params[0] as string);
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new ApiProblem(422, "VALIDATION_ERROR", "Invalid secret name", [{ path: "name", message: "use letters, digits, underscores, dots and hyphens" }]);
    const value = asRecord(ctx.body)?.value;
    if (typeof value !== "string" || !value) throw new ApiProblem(422, "VALIDATION_ERROR", "A value is required", [{ path: "value", message: "Field required" }]);
    const prior = db.secrets.get(name);
    const now = db.iso();
    const info = { name, created_at: prior?.info.created_at ?? now, updated_at: now };
    db.secrets.set(name, { info, value });
    return json(200, info);
  });
  route("DELETE", "/v1/secrets/{name}", (ctx) => {
    const name = decodeURIComponent(ctx.params[0] as string);
    if (!db.secrets.delete(name)) throw new ApiProblem(404, "SECRET_NOT_FOUND", `No secret '${name}'`);
    return new Response(null, { status: 204 });
  });

  // -------------------------------------------------------------------------------------- projects
  const liveProjects = () => [...db.projects.values()].filter((p) => !p.deleted);
  const getProject = (id: string): ProjectRow => {
    const p = db.projects.get(id);
    if (!p || p.deleted) throw new ApiProblem(404, "PROJECT_NOT_FOUND", `No project '${id}'`);
    return p;
  };
  const projectView = (p: ProjectRow, withVersions: boolean): Project => {
    const newest = [...p.versions].sort((a, b) => b.version - a.version)[0];
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      live_version: p.live_version,
      build_status: newest?.status ?? null,
      version: newest?.version ?? null,
      status: newest?.status ?? null,
      versions: withVersions ? [...p.versions].sort((a, b) => b.version - a.version).map((v) => ({ ...v, build_log: null, live: v.version === p.live_version })) : null,
      created_at: p.created_at,
      updated_at: p.updated_at,
    };
  };
  const versionView = (p: ProjectRow, v: ProjectVersion): ProjectVersion => ({ ...v, live: v.version === p.live_version });
  route("GET", "/v1/projects", (ctx) => {
    const limit = parseLimit(ctx.query);
    const page = paginate(liveProjects().sort((a, b) => b.updated_at.localeCompare(a.updated_at)), limit, ctx.query.get("cursor"));
    return json(200, { data: page.data.map((p) => projectView(p, false)), next_cursor: page.next_cursor } satisfies Page<Project>);
  });
  route("POST", "/v1/projects", async (ctx) => {
    let form: FormData;
    try {
      form = await ctx.request.formData();
    } catch {
      throw new ApiProblem(422, "VALIDATION_ERROR", "Expected a multipart upload with an archive", [{ path: "archive", message: "Field required" }]);
    }
    const file = form.get("archive");
    if (!file || typeof file === "string") throw new ApiProblem(422, "VALIDATION_ERROR", "Expected a multipart upload with an archive", [{ path: "archive", message: "Field required" }]);
    const f = file as File;
    if (f.size > 50 * 1024 * 1024) throw new ApiProblem(413, "ARCHIVE_TOO_LARGE", "The archive is larger than the 50 MB limit");
    if (!/\.zip$/i.test(f.name) || /(^|[-_.])(bad|broken)([-_.]|$)/i.test(f.name)) throw new ApiProblem(422, "INVALID_PROJECT", "The archive must be a zip with atliq.toml and requirements.lock", [{ path: "archive", message: "atliq.toml was not found in the archive" }]);
    const given = form.get("name");
    const name = (typeof given === "string" && given ? given : f.name.replace(/\.zip$/i, "").replace(/-\d+(\.\d+)*$/, "")).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    let project = liveProjects().find((p) => p.name === name);
    const at = db.now();
    if (!project) {
      project = { id: db.newId("prj", at), name, description: null, live_version: null, created_at: db.iso(at), updated_at: db.iso(at), deleted: false, versions: [] };
      db.projects.set(project.id, project);
    }
    const version: ProjectVersion = {
      project_id: project.id,
      version: (project.versions[project.versions.length - 1]?.version ?? 0) + 1,
      status: "queued",
      manifest: { project: { kind: "agent", name, entrypoint: `${name.replace(/-/g, "_")}.agent:agent` }, runtime: { python: ">=3.10", memory_mb: 256, timeout_s: 600, egress: [], env: ["ATLIQ_MODEL_API_KEY", "ATLIQ_MODEL_BASE_URL"] } },
      archive_sha256: Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(db.rng() * 16)]).join(""),
      build_log: "",
      error: null,
      created_by: ctx.actor.name,
      created_at: db.iso(at),
      built_at: null,
    };
    project.versions.push(version);
    project.updated_at = db.iso(at);
    scriptBuild(db, project, version, f);
    return json(202, projectView(project, true));
  });
  route("GET", "/v1/projects/{project_id}", (ctx) => json(200, projectView(getProject(ctx.params[0] as string), true)));
  route("DELETE", "/v1/projects/{project_id}", (ctx) => {
    getProject(ctx.params[0] as string).deleted = true;
    return new Response(null, { status: 204 });
  });
  route("GET", "/v1/projects/{project_id}/versions", (ctx) => {
    const p = getProject(ctx.params[0] as string);
    return json(200, { data: [...p.versions].sort((a, b) => b.version - a.version).map((v) => ({ ...versionView(p, v), build_log: null })), next_cursor: null });
  });
  route("GET", "/v1/projects/{project_id}/versions/{version}", (ctx) => {
    const p = getProject(ctx.params[0] as string);
    const v = p.versions.find((x) => x.version === Number(ctx.params[1]));
    if (!v) throw new ApiProblem(404, "VERSION_NOT_FOUND", `No version ${ctx.params[1]}`);
    return json(200, versionView(p, v));
  });
  route("POST", "/v1/projects/{project_id}/rollback", (ctx) => {
    const p = getProject(ctx.params[0] as string);
    const v = p.versions.find((x) => x.version === Number(asRecord(ctx.body)?.version));
    if (!v) throw new ApiProblem(404, "VERSION_NOT_FOUND", "That version does not exist");
    if (v.status !== "ready") throw new ApiProblem(409, "VERSION_NOT_READY", `Version ${v.version} is ${v.status}; only a ready version can be made live`);
    p.live_version = v.version;
    p.updated_at = db.iso();
    const agent = db.agents.get(p.name);
    if (agent) agent.live_version = v.version;
    return json(200, projectView(p, true));
  });

  // ---------------------------------------------------------------------------------- conversations
  route("POST", "/v1/conversations", (ctx) => {
    const agentId = asRecord(ctx.body)?.agent_id;
    if (typeof agentId !== "string") throw new ApiProblem(422, "VALIDATION_ERROR", "agent_id is required", [{ path: "agent_id", message: "Field required" }]);
    getAgent(agentId);
    const conv = { id: db.newId("cnv"), agent_id: agentId, created_at: db.iso(), messages: [] };
    db.conversations.set(conv.id, conv);
    return json(201, conv);
  });
  route("GET", "/v1/conversations/{conversation_id}", (ctx) => {
    const c = db.conversations.get(ctx.params[0] as string);
    if (!c) throw new ApiProblem(404, "CONVERSATION_NOT_FOUND", "No such conversation");
    return json(200, c);
  });

  // ------------------------------------------------------------------------------------- dispatcher
  async function handle(request: Request): Promise<Response> {
    await ready;
    const requestId = db.newId("req");
    const url = new URL(request.url, "http://mock.local");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();
    try {
      const candidates = routes.filter((r) => r.pattern.test(path));
      if (!candidates.length) throw new ApiProblem(404, "NOT_FOUND", `No route ${path}`);
      const match = candidates.find((r) => r.method === method);
      if (!match) throw new ApiProblem(405, "METHOD_NOT_ALLOWED", `${method} is not allowed on ${path}`);
      const actor = sessionOf(request);
      if (!match.public && !actor) throw new ApiProblem(401, "UNAUTHORIZED", "Sign in to continue");
      let rawBody = "";
      let body: unknown;
      const type = request.headers.get("content-type") ?? "";
      if (!["GET", "HEAD", "DELETE"].includes(method) && !type.includes("multipart")) {
        rawBody = await request.text();
        if (rawBody && !type.includes("yaml")) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            throw new ApiProblem(422, "VALIDATION_ERROR", "The request body is not valid JSON", [{ path: "<body>", message: "invalid JSON" }]);
          }
        }
      }
      const params = (match.pattern.exec(path) ?? []).slice(1).map((p) => decodeURIComponent(p));
      const response = await match.handler({ request, params, query: url.searchParams, actor: actor ?? { name: "anonymous", roles: [] }, body, rawBody });
      response.headers.set("X-Request-Id", requestId);
      return response;
    } catch (error) {
      if (error instanceof ApiProblem) {
        const r = problem(error, requestId);
        r.headers.set("X-Request-Id", requestId);
        return r;
      }
      const r = json(500, { error: { code: "INTERNAL", message: error instanceof Error ? error.message : "Internal error", request_id: requestId } });
      r.headers.set("X-Request-Id", requestId);
      return r;
    }
  }

  return { db, handle, ready, dispose: () => db.dispose() };

  function publicRun(run: RunRow) {
    const { cont: _cont, cancel_requested: _cancel, idempotency_key: _idem, ...rest } = run;
    void _cont;
    void _cancel;
    void _idem;
    return rest;
  }
}

function sseResponse(db: MockDb, runId: string, lastSeq: number, signal: AbortSignal): Response {
  const enc = new TextEncoder();
  const endStatuses = new Set(["waiting_approval", "succeeded", "failed", "cancelled"]);
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let sent = lastSeq;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        if (heartbeat) clearInterval(heartbeat);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      const pump = () => {
        if (closed) return;
        const events = db.events.get(runId) ?? [];
        for (const e of events) {
          if (e.seq <= sent) continue;
          sent = e.seq;
          controller.enqueue(enc.encode(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
        }
        const run = db.runs.get(runId);
        const last = events[events.length - 1];
        if (run && endStatuses.has(run.status) && last?.type === "run.status" && sent >= last.seq) close();
      };
      controller.enqueue(enc.encode("retry: 2000\n\n"));
      unsubscribe = db.subscribe(runId, pump);
      heartbeat = setInterval(() => {
        if (!closed) controller.enqueue(enc.encode(": keep-alive\n\n"));
      }, 15_000);
      signal.addEventListener("abort", close, { once: true });
      pump();
    },
    cancel() {
      unsubscribe?.();
      if (heartbeat) clearInterval(heartbeat);
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" } });
}

function scriptBuild(db: MockDb, project: ProjectRow, version: ProjectVersion, file: File): void {
  const steps: [number, string][] = [
    [300, `[build] unpacking ${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`],
    [500, "[build] checking atliq.toml and requirements.lock"],
    [600, "[build] uv venv --python 3.12"],
    [900, "[build] uv pip sync requirements.lock"],
    [700, "Resolved 36 packages in 0.8s\nInstalled 36 packages in 1.6s\n + atliq-sdk==1.0.0"],
    [600, `[build] dry import ${String((asRecord(asRecord(version.manifest)?.project)?.entrypoint) ?? "agent")} ... ok`],
  ];
  const append = (line: string) => {
    version.build_log = `${version.build_log ?? ""}${line}\n`;
  };
  const failing = /fail/i.test(file.name);
  void (async () => {
    await db.sleep(200);
    version.status = "building";
    for (const [ms, line] of steps) {
      await db.sleep(ms);
      append(line);
    }
    await db.sleep(200);
    version.built_at = db.iso();
    if (failing) {
      version.status = "failed";
      version.error = "the entrypoint could not be imported: ModuleNotFoundError: No module named 'northwind_sdk_extras'";
      append(`ModuleNotFoundError: No module named 'northwind_sdk_extras'\n[build] version ${version.version} failed`);
    } else {
      version.status = "ready";
      append(`[build] version ${version.version} is ready`);
      project.live_version = version.version;
      const at = db.iso();
      project.updated_at = at;
      if (!db.agents.has(project.name) || db.agents.get(project.name)?.deleted) {
        db.agents.set(project.name, { id: project.name, name: project.name, description: project.description, source: "project", project_id: project.id, live_version: version.version, versions: [], created_at: at, updated_at: at, deleted: false });
      } else {
        const agent = db.agents.get(project.name);
        if (agent) agent.live_version = version.version;
      }
    }
  })();
}
