import { stepsBefore, type GraphEdge } from "../spec/graph";
import { asRecord, stepsOf, type Step, type StepType } from "../spec/types";

export interface SuggestContext {
  /** `spec.input_schema`. */
  inputSchema?: Record<string, unknown> | null;
  /** The steps whose output a template may read, with the keys of each output. */
  steps: { id: string; type: StepType; outputKeys: string[] }[];
  /** Extra root names (policy rules also see `payload`, `tool` and `args`). */
  extra?: { root: string; keys?: string[] }[];
}

const BASE_ROOTS = ["input", "steps", "run", "conversation", "principal", "metadata", "usage"];

function schemaPaths(schema: unknown, prefix: string, depth: number, out: string[]): void {
  const props = asRecord(asRecord(schema)?.properties);
  if (!props) return;
  for (const [key, value] of Object.entries(props)) {
    const path = `${prefix}.${key}`;
    out.push(path);
    if (depth > 1 && asRecord(value)?.type === "object") schemaPaths(value, path, depth - 1, out);
  }
}

/** The keys a step's output is known to have (a JSON schema's properties, `text` for text output, and so on). */
export function stepOutputKeys(step: Step): string[] {
  switch (step.type) {
    case "llm":
    case "agent": {
      const out = asRecord(step.output);
      if (out?.format === "json") {
        const props = asRecord(asRecord(out.schema)?.properties);
        return props ? Object.keys(props) : [];
      }
      return ["text"];
    }
    case "approval":
      return ["decision", "payload", "approvers", "comment"];
    case "branch":
      return ["matched", "next"];
    default:
      return [];
  }
}

/** The steps that precede `stepId` on every path (or all other steps when the graph does not say). */
export function readableSteps(doc: unknown, stepId: string | null, edges: GraphEdge[], start: string | null): SuggestContext["steps"] {
  const all = stepsOf(doc).filter((s) => typeof s.id === "string" && s.id);
  let ids = all.map((s) => String(s.id)).filter((id) => id !== stepId);
  if (stepId && start) {
    const before = new Set(stepsBefore(stepId, start, edges));
    const narrowed = ids.filter((id) => before.has(id));
    if (narrowed.length || before.size === 0) ids = narrowed.length ? narrowed : ids;
  }
  return ids.map((id) => {
    const step = all.find((s) => s.id === id) as Step;
    return { id, type: step.type, outputKeys: stepOutputKeys(step) };
  });
}

export function candidatePaths(ctx: SuggestContext): string[] {
  const out: string[] = [];
  const roots = [...BASE_ROOTS, ...(ctx.extra ?? []).map((e) => e.root)];
  out.push(...roots);
  schemaPaths(ctx.inputSchema, "input", 2, out);
  for (const s of ctx.steps) {
    out.push(`steps.${s.id}`, `steps.${s.id}.output`);
    for (const k of s.outputKeys) out.push(`steps.${s.id}.output.${k}`);
    if (s.type === "approval") out.push(`steps.${s.id}.output.payload`);
  }
  out.push("principal.id", "principal.roles", "principal.claims", "run.id", "run.agent_id", "usage.input_tokens", "usage.output_tokens", "usage.model_calls", "usage.tool_calls");
  for (const e of ctx.extra ?? []) for (const k of e.keys ?? []) out.push(`${e.root}.${k}`);
  return [...new Set(out)];
}

/** Completions for the token the caret is at: paths that extend it, shortest first. */
export function suggest(prefix: string, ctx: SuggestContext, limit = 10): string[] {
  const all = candidatePaths(ctx);
  const lower = prefix.toLowerCase();
  const matches = all.filter((p) => p.toLowerCase().startsWith(lower) && p.length > prefix.length);
  // when the prefix ends in a dot, show only the next level
  const depth = prefix.split(".").length;
  const level = matches.filter((p) => p.split(".").length <= depth + (prefix.endsWith(".") ? 0 : 0) + 1);
  const list = (level.length ? level : matches).sort((a, b) => a.split(".").length - b.split(".").length || a.localeCompare(b));
  return list.slice(0, limit);
}

export interface TokenAt {
  /** Offset where the token starts. */
  start: number;
  /** Offset of the caret. */
  end: number;
  prefix: string;
}

/** The variable token before the caret, when the caret is inside an open `{{ ... }}`. */
export function tokenAt(text: string, caret: number): TokenAt | null {
  const before = text.slice(0, caret);
  const open = before.lastIndexOf("{{");
  if (open === -1) return null;
  if (before.lastIndexOf("}}") > open) return null;
  const m = /[A-Za-z_][A-Za-z0-9_.]*$/.exec(before);
  if (!m) return before.slice(open + 2).trim() === "" ? { start: caret, end: caret, prefix: "" } : null;
  if (m.index < open + 2) return null;
  // a token that follows `|` or `is` is a filter or test name, not a path
  const lead = before.slice(open + 2, m.index).trimEnd();
  if (lead.endsWith("|") || /\bis(\s+not)?$/.test(lead)) return null;
  return { start: m.index, end: caret, prefix: m[0] };
}
