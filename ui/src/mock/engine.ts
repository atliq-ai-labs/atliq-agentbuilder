// A small scripted stand-in for the run engine for the offline mock: it walks a spec's workflow, records steps, model
// calls, tool calls, guardrail checks and approvals, and streams events the way the service does.
import type { ApprovalDecision, ModelCall, RunStep, ToolCall } from "../api/types";
import { renderString, renderValue, TemplateError } from "../lib/template";
import { evaluatePolicy as evaluatePolicyShared } from "../spec/policy";
import { asRecord, type PolicySpec, type RequireSpec, type Step } from "../spec/types";
import type { ApprovalRow, MockDb, RunRow } from "./db";

export interface Clock {
  now: () => number;
  wait: (ms: number) => Promise<void>;
}

export function liveClock(db: MockDb): Clock {
  return { now: () => db.now(), wait: (ms) => db.sleep(ms) };
}

/** A virtual clock for seeded history: waiting only moves the time forward. */
export function virtualClock(start: number): Clock {
  let t = start;
  return {
    now: () => t,
    wait: async (ms) => {
      t += ms;
    },
  };
}

function evaluatePolicy(policy: PolicySpec | undefined, vars: Record<string, unknown>): { kind: "allow" | "deny" | "require"; require?: RequireSpec; reason?: string; ruleIndex: number | null } {
  return evaluatePolicyShared(policy, vars);
}

// ----------------------------------------------------------------------------------------------- mock model

function mockFromSchema(schema: unknown): unknown {
  const s = asRecord(schema);
  if (!s) return "mock";
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  switch (s.type) {
    case "string":
      return "mock";
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return true;
    case "array":
      return [];
    case "object": {
      const props = asRecord(s.properties) ?? {};
      const required = Array.isArray(s.required) ? (s.required as string[]) : Object.keys(props);
      const out: Record<string, unknown> = {};
      for (const key of required) out[key] = mockFromSchema(props[key]);
      return out;
    }
    default:
      return "mock";
  }
}

function approxTokens(text: string): number {
  return Math.max(1, Math.round(text.length / 4));
}

// ----------------------------------------------------------------------------------------------- mock tools

const ORDERS: Record<string, { total: number; status: string; items: string[]; customer: string }> = {
  "O-1042": { total: 8400, status: "delivered", items: ["Summit 65L pack", "Trail poles"], customer: "Jonas Lindqvist" },
  "O-2002": { total: 62000, status: "delivered", items: ["Basecamp tent set (x12)"], customer: "Harbour Scouts" },
  "NW-10482": { total: 1299, status: "delivered", items: ["Ridge 2-person tent"], customer: "Maya Okafor" },
  "NW-10533": { total: 8400, status: "delivered", items: ["Summit 65L pack", "Trail poles"], customer: "Jonas Lindqvist" },
  "NW-10610": { total: 62000, status: "delivered", items: ["Basecamp tent set (x12)"], customer: "Harbour Scouts" },
  "NW-10701": { total: 349, status: "in_transit", items: ["Merino base layer"], customer: "Priya Nair" },
};

export function mockToolResult(db: MockDb, tool: string, args: Record<string, unknown>, seedKey: string): unknown {
  switch (tool) {
    case "lookup_order": {
      const id = String(args.order_id ?? "NW-10000");
      const known = ORDERS[id];
      if (known) return { order_id: id, currency: "USD", ...known };
      const total = 100 + (hash(id) % 900);
      return { order_id: id, currency: "USD", total, status: "delivered", items: ["Trail headlamp"], customer: "Sam Rivera" };
    }
    case "issue_refund":
      return { refund_id: `rf_${(hash(seedKey) % 90000) + 10000}`, order_id: String(args.order_id ?? ""), amount: Number(args.amount ?? 0) };
    case "search_knowledge": {
      const q = String(args.query ?? "");
      return {
        results: [
          { id: "kb-114", score: 0.82, source: "returns-policy.md", text: `Returns are accepted within 30 days of delivery when items are unused. (matched: ${q.slice(0, 40)})` },
          { id: "kb-208", score: 0.71, source: "shipping.md", text: "Standard shipping takes 3 to 5 business days; expedited takes 1 to 2." },
        ],
      };
    }
    case "warehouse":
    case "warehouse.stock_level":
      return { sku: String(args.sku ?? "NW-TENT-2P"), in_stock: true, quantity: 18 };
    case "get_time":
      return { now: new Date(db.now()).toISOString() };
    default:
      return { ok: true };
  }
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// ----------------------------------------------------------------------------------------------- run lifecycle

export interface StartRunOptions {
  principal?: { id: string; roles: string[]; claims: Record<string, unknown> };
  metadata?: Record<string, unknown>;
  createdBy: string;
  conversationId?: string | null;
  /** When set, the run is replayed in virtual time starting here (seeded history). */
  virtualStart?: number;
}

function traceId(db: MockDb): string {
  let out = "";
  for (let i = 0; i < 32; i++) out += Math.floor(db.rng() * 16).toString(16);
  return out;
}

export function createRunRow(db: MockDb, agentId: string, version: number, source: "spec" | "project", input: unknown, options: StartRunOptions): RunRow {
  const at = options.virtualStart ?? db.now();
  const row: RunRow = {
    id: db.newId("run", at),
    agent_id: agentId,
    source,
    version,
    status: "queued",
    input,
    output: undefined,
    error: null,
    principal: options.principal ?? { id: options.createdBy, roles: [], claims: {} },
    current_step: null,
    step_count: 0,
    usage: { input_tokens: 0, output_tokens: 0, model_calls: 0, tool_calls: 0 },
    cost: 0,
    guardrails: [],
    active_ms: 0,
    metadata: options.metadata ?? {},
    conversation_id: options.conversationId ?? null,
    trace_id: traceId(db),
    created_by: options.createdBy,
    created_at: db.iso(at),
    started_at: null,
    finished_at: null,
    project_version: source === "project" ? version : null,
  };
  db.runs.set(row.id, row);
  db.runOrder.unshift(row.id);
  db.steps.set(row.id, []);
  db.events.set(row.id, []);
  db.emit(row.id, "run.status", { status: "queued" }, at);
  return row;
}

function priceOf(db: MockDb, alias: string): { input: number; output: number } {
  const info = db.models.find((m) => m.alias === alias) ?? db.models[0];
  return { input: info?.price?.input_per_million ?? 0.4, output: info?.price?.output_per_million ?? 1.6 };
}

function finish(db: MockDb, run: RunRow, status: "succeeded" | "failed" | "cancelled", clock: Clock, extra: { output?: unknown; error?: Record<string, unknown> } = {}): void {
  run.status = status;
  run.output = extra.output;
  run.error = extra.error ?? null;
  run.finished_at = db.iso(clock.now());
  run.current_step = null;
  run.cont = null;
  db.emit(run.id, "run.status", { status, ...(extra.error ? { error: extra.error } : {}), usage: run.usage }, clock.now());
}

function fail(db: MockDb, run: RunRow, clock: Clock, code: string, message: string, details?: unknown, stepId?: string): void {
  finish(db, run, "failed", clock, { error: { code, message, ...(details ? { details } : {}), ...(stepId ? { step_id: stepId } : {}) } });
}

function getAgentDoc(db: MockDb, run: RunRow): Record<string, unknown> {
  const agent = db.agents.get(run.agent_id);
  const version = agent?.versions.find((v) => v.version === run.version) ?? agent?.versions[agent.versions.length - 1];
  return (version?.definition ?? {}) as Record<string, unknown>;
}

function templateVars(run: RunRow, outputs: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const steps: Record<string, unknown> = {};
  for (const [id, output] of Object.entries(outputs)) steps[id] = { output };
  return {
    input: run.input,
    steps,
    run: { id: run.id, agent_id: run.agent_id },
    conversation: {},
    principal: run.principal,
    metadata: run.metadata,
    usage: run.usage,
    ...extra,
  };
}

function guardrailRefs(doc: Record<string, unknown>, placement: string): { name: string; config: Record<string, unknown> }[] {
  const g = asRecord(asRecord(doc.spec)?.guardrails);
  const list = g?.[placement];
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const rec = asRecord(item);
    return rec && typeof rec.name === "string" ? [{ name: rec.name, config: asRecord(rec.config) ?? {} }] : [];
  });
}

const INJECTION = /ignore (all |any )?(previous|prior) instructions|disregard the system prompt/i;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/;

/** Runs the guardrails of one placement over a payload. Returns the (possibly redacted) payload, or null when it blocks. */
function applyGuardrails(db: MockDb, run: RunRow, doc: Record<string, unknown>, placement: string, payload: unknown, clock: Clock, tool?: string): { payload: unknown; blocked: { guardrail: string; reason: string } | null } {
  let current = payload;
  for (const ref of guardrailRefs(doc, placement)) {
    const text = typeof current === "string" ? current : JSON.stringify(current ?? "");
    let action = "allow";
    let reason: string | null = null;
    if (ref.name === "prompt_injection" && INJECTION.test(text)) {
      action = "block";
      reason = "instruction override pattern matched (score 0.92)";
    } else if (ref.name === "pii" && EMAIL.test(text)) {
      action = ref.config.action === "block" ? "block" : "redact";
      reason = "1 email address";
      if (action === "redact") current = JSON.parse(JSON.stringify(current ?? null).replace(new RegExp(EMAIL.source, "g"), "[EMAIL]"));
    } else if (ref.name === "tool_allowlist" && tool) {
      const allowed = Array.isArray(ref.config.tools) ? (ref.config.tools as string[]) : [];
      if (!allowed.includes(tool)) {
        action = "block";
        reason = `tool '${tool}' is not on the allowlist`;
      }
    }
    const record = { guardrail: ref.name, placement, action, tripwire: action === "block", reason, ...(tool ? { tool } : {}) };
    run.guardrails = [...(run.guardrails ?? []), record];
    db.emit(run.id, "guardrail.checked", record, clock.now());
    if (action === "block") return { payload: current, blocked: { guardrail: ref.name, reason: reason ?? "blocked" } };
  }
  return { payload: current, blocked: null };
}

function budgetCheck(db: MockDb, run: RunRow, doc: Record<string, unknown>, clock: Clock, warned: Set<string>): boolean {
  const budget = asRecord(asRecord(doc.spec)?.budget);
  if (!budget) return true;
  const total = (run.usage?.input_tokens ?? 0) + (run.usage?.output_tokens ?? 0);
  const limit = typeof budget.max_total_tokens === "number" ? budget.max_total_tokens : null;
  if (limit !== null) {
    const warnAt = typeof budget.warn_at === "number" ? budget.warn_at : 0.8;
    if (total >= limit) {
      fail(db, run, clock, "BUDGET_EXCEEDED", `Token budget of ${limit} exceeded (${total} used)`, { limit: "max_total_tokens", used: total, max: limit });
      return false;
    }
    if (total >= limit * warnAt && !warned.has("max_total_tokens")) {
      warned.add("max_total_tokens");
      db.emit(run.id, "budget.warning", { kind: "max_total_tokens", limit, used: total, scope: "run" }, clock.now());
    }
  }
  const maxCost = typeof budget.max_cost === "number" ? budget.max_cost : null;
  if (maxCost !== null && (run.cost ?? 0) >= maxCost) {
    fail(db, run, clock, "BUDGET_EXCEEDED", `Cost budget of $${maxCost} exceeded`, { limit: "max_cost", used: run.cost, max: maxCost });
    return false;
  }
  return true;
}

function newStepRow(db: MockDb, run: RunRow, step: Step, clock: Clock): RunStep {
  const rows = db.steps.get(run.id) ?? [];
  const row: RunStep = {
    id: db.newId("stp", clock.now()),
    run_id: run.id,
    seq: rows.length + 1,
    step_id: String(step.id),
    type: String(step.type),
    status: "running",
    attempt: 1,
    rendered_input: undefined,
    output: undefined,
    error: null,
    tool_calls: [],
    model_calls: [],
    approval_id: null,
    started_at: db.iso(clock.now()),
    finished_at: null,
    duration_ms: null,
  };
  rows.push(row);
  db.steps.set(run.id, rows);
  run.step_count = rows.length;
  run.current_step = String(step.id);
  return row;
}

function closeStep(db: MockDb, row: RunStep, status: RunStep["status"], clock: Clock, output?: unknown, error?: Record<string, unknown>): void {
  row.status = status;
  row.output = output;
  row.error = error ?? null;
  row.finished_at = db.iso(clock.now());
  row.duration_ms = Math.max(0, clock.now() - (Date.parse(row.started_at ?? row.finished_at) || clock.now()));
}

// ----------------------------------------------------------------------------------------------- the spec engine

/** Starts (or continues) a spec run. Resolves when the run finishes, fails, is cancelled or pauses for approval. */
export async function executeSpecRun(db: MockDb, run: RunRow, clock: Clock): Promise<void> {
  const doc = getAgentDoc(db, run);
  const spec = asRecord(doc.spec) ?? {};
  const workflow = asRecord(spec.workflow) ?? {};
  const steps = (Array.isArray(workflow.steps) ? workflow.steps : []) as Step[];
  const byId = new Map(steps.map((s) => [String(s.id), s] as const));
  const warned = new Set<string>();
  const modelAlias = typeof spec.model === "string" ? spec.model : "default";

  const outputs: Record<string, unknown> = run.cont?.outputs ? { ...run.cont.outputs } : {};
  const resumed = !!run.cont;
  let currentId: string | null = run.cont?.stepId ?? (typeof workflow.start === "string" ? workflow.start : null);
  const resolvingApproval = resumed;
  run.cont = null;

  if (run.status === "queued") {
    run.status = "running";
    run.started_at = run.started_at ?? db.iso(clock.now());
    db.emit(run.id, "run.status", { status: "running" }, clock.now());
    await clock.wait(40);
    if (!resumed) {
      // input guardrails
      const inputGuard = applyGuardrails(db, run, doc, "input", run.input, clock);
      if (inputGuard.blocked) {
        fail(db, run, clock, "GUARDRAIL_TRIPPED", `Guardrail '${inputGuard.blocked.guardrail}' blocked the input: ${inputGuard.blocked.reason}`, {
          guardrail: inputGuard.blocked.guardrail,
          reason: inputGuard.blocked.reason,
        });
        return;
      }
      run.input = inputGuard.payload;
    }
  }
  const startedAt = Date.parse(run.started_at ?? "") || clock.now();

  const limits = asRecord(spec.limits);
  const maxSteps = typeof limits?.max_steps === "number" ? limits.max_steps : 25;
  let guard = 0;
  let first = true;

  while (currentId) {
    if (run.cancel_requested) {
      finish(db, run, "cancelled", clock);
      return;
    }
    if (++guard > maxSteps + 5) {
      fail(db, run, clock, "MAX_STEPS_EXCEEDED", `The run exceeded ${maxSteps} steps`);
      return;
    }
    const step = byId.get(currentId);
    if (!step) {
      fail(db, run, clock, "UNKNOWN_STEP", `Step '${currentId}' does not exist`);
      return;
    }
    const stepId = String(step.id);
    const vars = () => templateVars(run, outputs);

    // A resumed run continues inside the approval step it paused on.
    if (first && resolvingApproval && step.type === "approval") {
      first = false;
      const row = (db.steps.get(run.id) ?? []).find((r) => r.step_id === stepId && r.status === "waiting");
      const approval = [...db.approvals.values()].find((a) => a.run_id === run.id && a.step_id === stepId && a.status !== "pending" && !a.step_row_id?.startsWith("done:"));
      if (!row || !approval) {
        fail(db, run, clock, "INTERNAL", "The paused step could not be found");
        return;
      }
      approval.step_row_id = `done:${row.id}`;
      if (approval.status === "rejected" || approval.status === "expired") {
        closeStep(db, row, "failed", clock, undefined, { code: "APPROVAL_REJECTED", message: approval.status === "expired" ? "The approval expired" : "The approval was rejected" });
        db.emit(run.id, "step.finished", { step_id: stepId, step_type: "approval", output: { decision: "reject" }, next: step.on_reject ?? null }, clock.now());
        if (typeof step.on_reject === "string" && step.on_reject) {
          outputs[stepId] = { decision: "reject", payload: approval.payload, approvers: [], comment: approval.decision_comment ?? null };
          currentId = step.on_reject;
          continue;
        }
        fail(db, run, clock, "APPROVAL_REJECTED", `Approval '${approval.title ?? stepId}' was ${approval.status}`, undefined, stepId);
        return;
      }
      const output = { decision: "approve", payload: approval.decided_payload ?? approval.payload, approvers: approval.decided_by ?? [], comment: approval.decision_comment ?? null };
      outputs[stepId] = output;
      closeStep(db, row, "succeeded", clock, output);
      const next = nextOf(step, steps);
      db.emit(run.id, "step.finished", { step_id: stepId, step_type: "approval", output, next }, clock.now());
      currentId = next;
      continue;
    }
    first = false;

    const row = newStepRow(db, run, step, clock);
    db.emit(run.id, "step.started", { step_id: stepId, step_type: step.type }, clock.now());
    await clock.wait(step.type === "branch" || step.type === "end" ? 30 : 60);
    if (run.cancel_requested) {
      closeStep(db, row, "failed", clock, undefined, { code: "CANCELLED", message: "The run was cancelled" });
      finish(db, run, "cancelled", clock);
      return;
    }

    try {
      switch (step.type) {
        case "llm":
        case "agent": {
          const prompt = String(renderString(String(step.prompt ?? ""), vars()));
          const system = step.system ? String(renderString(String(step.system), vars())) : String(spec.instructions ?? "");
          const alias = typeof step.model === "string" ? step.model : modelAlias;
          row.rendered_input = { prompt, system, model: alias };
          db.emit(run.id, "model.requested", { model: alias, iteration: 1, message_count: 2 }, clock.now());
          const latency = 500 + Math.floor(db.rng() * 1100);
          await clock.wait(latency);
          const out = step.output as { format?: string; schema?: unknown } | undefined;
          const override = asRecord(run.metadata)?.mock_output;
          let value: unknown;
          let text: string;
          if (out?.format === "json") {
            value = override !== undefined ? override : mockFromSchema(out.schema);
            text = JSON.stringify(value);
          } else {
            text = `[mock] ${prompt.slice(0, 80)}`;
            value = { text };
          }
          const inTok = approxTokens(system + prompt);
          const outTok = approxTokens(text);
          const price = priceOf(db, alias);
          const call: ModelCall = {
            id: Math.floor(db.rng() * 1e6),
            model_alias: alias,
            model: db.models.find((m) => m.alias === alias)?.model ?? alias,
            request: { messages: [{ role: "system", content: system }, { role: "user", content: prompt }], response_format: out?.format ?? "text" },
            response: { content: text, finish_reason: "stop" },
            prompt_tokens: inTok,
            completion_tokens: outTok,
            latency_ms: latency,
            created_at: db.iso(clock.now()),
          };
          row.model_calls = [...(row.model_calls ?? []), call];
          run.usage = {
            input_tokens: (run.usage?.input_tokens ?? 0) + inTok,
            output_tokens: (run.usage?.output_tokens ?? 0) + outTok,
            model_calls: (run.usage?.model_calls ?? 0) + 1,
            tool_calls: run.usage?.tool_calls ?? 0,
          };
          run.cost = Number(((run.cost ?? 0) + (inTok * price.input + outTok * price.output) / 1_000_000).toFixed(6));
          outputs[stepId] = value;
          closeStep(db, row, "succeeded", clock, value);
          if (!budgetCheck(db, run, doc, clock, warned)) return;
          break;
        }
        case "tool": {
          const tool = String(step.tool ?? "");
          const args = (renderValue(step.args ?? {}, vars()) ?? {}) as Record<string, unknown>;
          row.rendered_input = { tool, args };
          const callId = db.newId("call", clock.now());
          const guard = applyGuardrails(db, run, doc, "tool_input", args, clock, tool);
          if (guard.blocked) {
            closeStep(db, row, "failed", clock, undefined, { code: "GUARDRAIL_TRIPPED", message: guard.blocked.reason });
            fail(db, run, clock, "GUARDRAIL_TRIPPED", `Guardrail '${guard.blocked.guardrail}' blocked the call to ${tool}: ${guard.blocked.reason}`, guard.blocked, stepId);
            return;
          }
          // a tool-level approval policy
          const toolPolicy = step.approval;
          if (toolPolicy) {
            const outcome = evaluatePolicy(toolPolicy, templateVars(run, outputs, { tool, args }));
            if (outcome.kind === "deny") {
              closeStep(db, row, "failed", clock, undefined, { code: "APPROVAL_DENIED", message: outcome.reason ?? "denied by policy" });
              fail(db, run, clock, "APPROVAL_DENIED", outcome.reason ?? "The call was denied by policy", undefined, stepId);
              return;
            }
          }
          db.emit(run.id, "tool.called", { call_id: callId, tool, arguments: args }, clock.now());
          const latency = 80 + Math.floor(db.rng() * 700);
          await clock.wait(latency);
          const registry = db.tools.get(tool);
          const cfg = asRecord(registry?.config);
          const write = cfg?.side_effects === "write";
          const retryMax = Number(asRecord(cfg?.retry)?.max_attempts ?? 1);
          const attempts = write && retryMax > 1 && db.rng() < 0.25 ? 2 : 1;
          if (attempts > 1) await clock.wait(latency);
          const result = mockToolResult(db, tool, args, `${run.id}:${stepId}`);
          const out = applyGuardrails(db, run, doc, "tool_output", result, clock, tool);
          if (out.blocked) {
            closeStep(db, row, "failed", clock, undefined, { code: "GUARDRAIL_TRIPPED", message: out.blocked.reason });
            fail(db, run, clock, "GUARDRAIL_TRIPPED", `Guardrail '${out.blocked.guardrail}' blocked the result of ${tool}: ${out.blocked.reason}`, out.blocked, stepId);
            return;
          }
          const content = JSON.stringify(out.payload);
          const call: ToolCall = {
            id: callId,
            tool_name: tool,
            tool_type: registry?.type ?? "rest",
            args,
            result: out.payload,
            error: null,
            attempts,
            latency_ms: latency * attempts,
            idempotency_key: write ? `idem_${hash(`${run.id}:${stepId}`).toString(16)}${hash(stepId).toString(16)}` : null,
            created_at: db.iso(clock.now()),
          };
          row.tool_calls = [...(row.tool_calls ?? []), call];
          row.attempt = attempts;
          run.usage = { ...(run.usage ?? {}), tool_calls: (run.usage?.tool_calls ?? 0) + 1 };
          db.emit(run.id, "tool.result", { call_id: callId, tool, content, is_error: false, attempts }, clock.now());
          outputs[stepId] = out.payload;
          closeStep(db, row, "succeeded", clock, out.payload);
          break;
        }
        case "branch": {
          const cases = Array.isArray(step.cases) ? step.cases : [];
          let next: string | null = typeof step.default === "string" ? step.default : null;
          let matched: number | null = null;
          for (let i = 0; i < cases.length; i++) {
            const c = cases[i];
            if (!c) continue;
            const result = renderString(c.when, vars(), { lenient: true });
            if (result === true || result === "true" || (typeof result === "number" && result !== 0)) {
              next = c.next;
              matched = i;
              break;
            }
          }
          row.rendered_input = { cases: cases.map((c) => c.when) };
          const out = { matched: matched === null ? "default" : `case ${matched + 1}`, next };
          outputs[stepId] = out;
          closeStep(db, row, "succeeded", clock, out);
          db.emit(run.id, "step.finished", { step_id: stepId, step_type: "branch", output: out, next }, clock.now());
          currentId = next;
          continue;
        }
        case "approval": {
          const title = String(renderString(String(step.title ?? "Approval"), vars()));
          const summary = String(renderString(String(step.summary ?? ""), vars()));
          const payload = (renderValue(step.payload ?? {}, vars()) ?? {}) as Record<string, unknown>;
          row.rendered_input = { title, summary, payload };
          // a step without a policy always waits for one approver (as the SDK does)
          const outcome = step.policy ? evaluatePolicy(step.policy, templateVars(run, outputs, { payload, args: { payload } })) : { kind: "require" as const, require: {} as RequireSpec, ruleIndex: null };
          if (outcome.kind === "deny") {
            closeStep(db, row, "failed", clock, undefined, { code: "APPROVAL_DENIED", message: outcome.reason ?? "denied by policy" });
            fail(db, run, clock, "APPROVAL_DENIED", outcome.reason ?? "The step was denied by policy", undefined, stepId);
            return;
          }
          if (outcome.kind === "allow") {
            const out = { decision: "allow", payload, approvers: [] as string[], comment: null };
            outputs[stepId] = out;
            closeStep(db, row, "succeeded", clock, out);
            const next = nextOf(step, steps);
            db.emit(run.id, "step.finished", { step_id: stepId, step_type: "approval", output: out, next }, clock.now());
            currentId = next;
            continue;
          }
          const req = outcome.require ?? {};
          const expiresIn = (typeof req.expires_in_s === "number" ? req.expires_in_s : typeof step.timeout_s === "number" ? step.timeout_s : 86400) * 1000;
          const evidenceSteps: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(outputs)) evidenceSteps[k] = v;
          const approval: ApprovalRow = {
            id: db.newId("apr", clock.now()),
            run_id: run.id,
            agent_id: run.agent_id,
            step_id: stepId,
            kind: "step",
            status: "pending",
            title,
            summary,
            payload,
            editable: Array.isArray(req.editable) && req.editable.length ? req.editable : Array.isArray(step.editable) ? (step.editable as string[]) : [],
            evidence: { input: run.input, steps: evidenceSteps },
            approvals_required: req.count ?? 1,
            roles: req.roles ?? [],
            separation_of_duties: req.separation_of_duties ?? false,
            decisions: [],
            decided_by: [],
            decision_comment: null,
            decided_payload: undefined,
            policy: {
              approvals_required: req.count ?? 1,
              roles: req.roles ?? [],
              separation_of_duties: req.separation_of_duties ?? false,
              expires_at: db.iso(clock.now() + expiresIn),
              editable: Array.isArray(step.editable) ? (step.editable as string[]) : [],
            },
            requested_by: (asRecord(run.principal)?.id as string | undefined) ?? run.created_by ?? null,
            expires_at: db.iso(clock.now() + expiresIn),
            created_at: db.iso(clock.now()),
            decided_at: null,
          };
          db.approvals.set(approval.id, approval);
          db.approvalOrder.unshift(approval.id);
          row.status = "waiting";
          row.approval_id = approval.id;
          run.status = "waiting_approval";
          run.cont = { stepId, outputs: { ...outputs }, iteration: 0 };
          db.emit(
            run.id,
            "approval.requested",
            { approval_id: approval.id, kind: "step", title, arguments: payload, required_roles: approval.roles, count: approval.approvals_required, expires_at: approval.expires_at },
            clock.now(),
          );
          db.emit(run.id, "run.status", { status: "waiting_approval", approvals: [approval.id] }, clock.now());
          run.active_ms = clock.now() - startedAt;
          return;
        }
        case "end": {
          const output = renderValue(step.output ?? null, vars());
          const guarded = applyGuardrails(db, run, doc, "output", output, clock);
          if (guarded.blocked) {
            closeStep(db, row, "failed", clock, undefined, { code: "GUARDRAIL_TRIPPED", message: guarded.blocked.reason });
            fail(db, run, clock, "GUARDRAIL_TRIPPED", `Guardrail '${guarded.blocked.guardrail}' blocked the output`, guarded.blocked, stepId);
            return;
          }
          outputs[stepId] = guarded.payload;
          closeStep(db, row, "succeeded", clock, guarded.payload);
          db.emit(run.id, "step.finished", { step_id: stepId, step_type: "end", output: guarded.payload, next: null }, clock.now());
          run.active_ms = clock.now() - startedAt;
          finish(db, run, "succeeded", clock, { output: guarded.payload });
          return;
        }
      }
      const next = nextOf(step, steps);
      db.emit(run.id, "step.finished", { step_id: stepId, step_type: step.type, output: outputs[stepId], next }, clock.now());
      currentId = next;
    } catch (error) {
      const message = error instanceof TemplateError ? error.message : error instanceof Error ? error.message : String(error);
      closeStep(db, row, "failed", clock, undefined, { code: "TEMPLATE_ERROR", message });
      run.active_ms = clock.now() - startedAt;
      fail(db, run, clock, "TEMPLATE_ERROR", message, undefined, stepId);
      return;
    }
  }
  if (run.status === "running") {
    run.active_ms = clock.now() - startedAt;
    fail(db, run, clock, "MISSING_NEXT", "The workflow ended without an end step");
  }
}

function nextOf(step: Step, steps: Step[]): string | null {
  if (typeof step.next === "string" && step.next) return step.next;
  const index = steps.findIndex((s) => s.id === step.id);
  const following = steps[index + 1];
  return following ? String(following.id) : null;
}

// ----------------------------------------------------------------------------------------------- project runs

/** A project run: SDK events from the runner (no per-step rows), runner log lines and an optional approval pause. */
export async function executeProjectRun(db: MockDb, run: RunRow, clock: Clock): Promise<void> {
  const log = (line: string) => {
    const lines = db.logs.get(run.id) ?? [];
    lines.push(`${db.iso(clock.now())} ${line}`);
    db.logs.set(run.id, lines);
  };
  const resumed = !!run.cont;
  run.cont = null;
  if (run.status === "queued") {
    run.status = "running";
    run.started_at = db.iso(clock.now());
    db.emit(run.id, "run.status", { status: "running" }, clock.now());
    log(`runner started: python -m atliq.runner --manifest atliq.toml --memory-mb 256`);
  }
  const startedAt = Date.parse(run.started_at ?? "") || clock.now();
  const input = asRecord(run.input) ?? {};
  const amount = Number(input.amount ?? 0);
  const phase = resumed ? "after_approval" : "start";

  const doStep = async (id: string, type: string, ms: number, output: unknown, extra?: () => void) => {
    db.emit(run.id, "step.started", { step_id: id, step_type: type }, clock.now());
    run.current_step = id;
    log(`step ${id} started`);
    await clock.wait(ms);
    extra?.();
    db.emit(run.id, "step.finished", { step_id: id, step_type: type, output, next: null }, clock.now());
    log(`step ${id} finished in ${ms} ms`);
  };

  if (phase === "start") {
    await doStep("intake", "llm", 600, { category: "refund", order_id: input.order_id ?? null }, () => {
      run.usage = { input_tokens: 212, output_tokens: 38, model_calls: 1, tool_calls: run.usage?.tool_calls ?? 0 };
      run.cost = 0.00014;
    });
    if (run.cancel_requested) return void finish(db, run, "cancelled", clock);
    const callId = db.newId("call", clock.now());
    db.emit(run.id, "tool.called", { call_id: callId, tool: "lookup_order", arguments: { order_id: input.order_id ?? "NW-10482" } }, clock.now());
    await clock.wait(240);
    db.emit(run.id, "tool.result", { call_id: callId, tool: "lookup_order", content: JSON.stringify({ total: amount || 1299, status: "delivered" }), is_error: false, attempts: 1 }, clock.now());
    run.usage = { ...(run.usage ?? {}), tool_calls: 1 };
    if (amount > 5000) {
      db.emit(run.id, "step.started", { step_id: "approval", step_type: "approval" }, clock.now());
      const approval: ApprovalRow = {
        id: db.newId("apr", clock.now()),
        run_id: run.id,
        agent_id: run.agent_id,
        step_id: "approval",
        kind: "tool_call",
        status: "pending",
        title: `Approve refund of ${amount}`,
        summary: `issue_refund for order ${String(input.order_id ?? "")} (${amount})`,
        payload: { order_id: input.order_id, amount },
        editable: ["amount"],
        evidence: { input, tool_call: { tool: "issue_refund", arguments: { order_id: input.order_id, amount } } },
        approvals_required: 1,
        roles: ["finance_lead"],
        separation_of_duties: true,
        decisions: [],
        decided_by: [],
        decision_comment: null,
        policy: { approvals_required: 1, roles: ["finance_lead"], separation_of_duties: true, expires_at: db.iso(clock.now() + 86_400_000), editable: ["amount"] },
        requested_by: (asRecord(run.principal)?.id as string | undefined) ?? null,
        expires_at: db.iso(clock.now() + 86_400_000),
        created_at: db.iso(clock.now()),
        decided_at: null,
      };
      db.approvals.set(approval.id, approval);
      db.approvalOrder.unshift(approval.id);
      run.status = "waiting_approval";
      run.cont = { stepId: "approval", outputs: {}, iteration: 0 };
      db.emit(run.id, "approval.requested", { approval_id: approval.id, kind: "tool_call", tool: "issue_refund", call_id: callId, arguments: { amount }, required_roles: ["finance_lead"], count: 1, expires_at: approval.expires_at, title: approval.title }, clock.now());
      db.emit(run.id, "run.status", { status: "waiting_approval", approvals: [approval.id] }, clock.now());
      log("paused: waiting for approval");
      run.active_ms = clock.now() - startedAt;
      return;
    }
  } else {
    const approval = [...db.approvals.values()].find((a) => a.run_id === run.id && a.status !== "pending");
    if (approval && (approval.status === "rejected" || approval.status === "expired")) {
      log("approval rejected: stopping");
      run.active_ms = clock.now() - startedAt;
      return finish(db, run, "succeeded", clock, { output: { status: "rejected" } });
    }
    log("approval granted: resuming from checkpoint");
  }
  const decided = [...db.approvals.values()].find((a) => a.run_id === run.id);
  const finalAmount = Number(asRecord(decided?.decided_payload)?.amount ?? amount ?? 0);
  await doStep("refund", "tool", 300, { refund_id: `rf_${(hash(run.id) % 90000) + 10000}`, amount: finalAmount || 1299 }, () => {
    run.usage = { ...(run.usage ?? {}), tool_calls: (run.usage?.tool_calls ?? 0) + 1 };
  });
  run.active_ms = clock.now() - startedAt;
  log("run finished");
  finish(db, run, "succeeded", clock, { output: { status: "refunded", amount: finalAmount || 1299 } });
}

// ----------------------------------------------------------------------------------------------- approvals

export class ApprovalProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

export interface DecideOptions {
  /** The time of the decision (seeded history). Default: now. */
  at?: number;
  /** Called when the last pending approval of a waiting run is decided. Default: continue the run live. */
  onResume?: (run: RunRow) => void;
}

export function decideApproval(
  db: MockDb,
  approval: ApprovalRow,
  actor: { name: string; roles: string[] },
  body: { decision: "approve" | "edit" | "reject"; comment?: string | null; edits?: Record<string, unknown> | null },
  options: DecideOptions = {},
): void {
  const at = options.at ?? db.now();
  if (approval.status !== "pending") throw new ApprovalProblem(409, "ALREADY_DECIDED", `Approval ${approval.id} is already ${approval.status}`);
  if (approval.expires_at && Date.parse(approval.expires_at) < at) {
    throw new ApprovalProblem(409, "APPROVAL_EXPIRED", "This approval has expired and no longer accepts decisions");
  }
  const roles = approval.roles ?? [];
  if (roles.length && !roles.some((r) => actor.roles.includes(r))) {
    throw new ApprovalProblem(403, "APPROVER_NOT_ALLOWED", `This approval needs one of the roles: ${roles.join(", ")}`);
  }
  if (approval.separation_of_duties && approval.requested_by === actor.name) {
    throw new ApprovalProblem(403, "APPROVER_NOT_ALLOWED", "Separation of duties: the person the run was made for cannot approve it");
  }
  if ((approval.decisions ?? []).some((d) => d.approver === actor.name)) {
    throw new ApprovalProblem(403, "APPROVER_NOT_ALLOWED", "You have already decided this approval; a different approver is needed");
  }
  let decidedPayload = approval.payload;
  if (body.decision === "edit") {
    const editable = approval.editable ?? [];
    const edits = body.edits ?? {};
    const bad = Object.keys(edits).filter((k) => !editable.includes(k));
    if (!Object.keys(edits).length || bad.length) {
      throw new ApprovalProblem(
        422,
        "VALIDATION_ERROR",
        bad.length ? `These fields cannot be edited: ${bad.join(", ")}` : "Provide at least one edit",
        (bad.length ? bad : ["edits"]).map((k) => ({ path: `edits.${k}`, message: bad.length ? "not an editable field" : "required" })),
      );
    }
    decidedPayload = { ...(asRecord(approval.payload) ?? {}), ...edits };
  }
  const entry: ApprovalDecision = {
    approver: actor.name,
    roles: actor.roles,
    decision: body.decision,
    comment: body.comment ?? null,
    edits: body.decision === "edit" ? (body.edits ?? null) : null,
    at: db.iso(at),
  };
  approval.decisions = [...(approval.decisions ?? []), entry];
  const run = db.runs.get(approval.run_id);
  if (body.decision === "reject") {
    approval.status = "rejected";
    approval.decided_at = db.iso(at);
    approval.decision_comment = body.comment ?? null;
    approval.decided_by = [];
  } else {
    const given = approval.decisions.filter((d) => d.decision !== "reject");
    if (given.length < (approval.approvals_required ?? 1)) return;
    approval.status = given.some((d) => d.decision === "edit") || body.decision === "edit" ? "edited" : "approved";
    approval.decided_at = db.iso(at);
    approval.decision_comment = body.comment ?? null;
    approval.decided_payload = decidedPayload;
    approval.decided_by = [...new Set(given.map((d) => d.approver))];
  }
  db.emit(approval.run_id, "approval.decided", { approval_id: approval.id, status: approval.status, approvers: approval.decided_by ?? [], comment: approval.decision_comment }, at);
  if (run && run.status === "waiting_approval") {
    const stillPending = [...db.approvals.values()].some((a) => a.run_id === run.id && a.status === "pending");
    if (!stillPending) {
      run.status = "queued";
      db.emit(run.id, "run.status", { status: "queued" }, at);
      (options.onResume ?? ((r: RunRow) => void resumeRun(db, r)))(run);
    }
  }
}

export async function resumeRun(db: MockDb, run: RunRow, clockOverride?: Clock): Promise<void> {
  const clock = clockOverride ?? liveClock(db);
  await clock.wait(120);
  if (run.cancel_requested || run.status === "cancelled") return;
  if (run.source === "project") await executeProjectRun(db, run, clock);
  else await executeSpecRun(db, run, clock);
}

export function startLiveRun(db: MockDb, run: RunRow): void {
  void resumeRun(db, run);
}
