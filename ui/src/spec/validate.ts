import { checkTemplate, referencedPaths, referencedSteps } from "../lib/template";
import { GUARDRAIL_NAMES } from "./catalog";
import { edgesOfDocument, reachableFrom, stepsBefore } from "./graph";
import { API_VERSION, asRecord, GUARDRAIL_PLACEMENTS, isStepType, type SpecIssue } from "./types";

const ROOTS = new Set(["input", "steps", "run", "conversation", "principal", "metadata", "usage", "payload", "tool", "args"]);
const SLUG = /^[a-z0-9-]{3,48}$/;
const SCOPE = /^(agent|key|principal|claim:[A-Za-z0-9_.-]+)$/;

const ALLOWED_KEYS: Record<string, string[]> = {
  llm: ["id", "type", "next", "prompt", "system", "model", "temperature", "max_tokens", "history", "output"],
  agent: ["id", "type", "next", "prompt", "tools", "max_iterations", "system", "model", "history", "output"],
  tool: ["id", "type", "next", "tool", "args", "timeout_s", "retry", "on_error", "approval"],
  branch: ["id", "type", "cases", "default"],
  approval: ["id", "type", "next", "title", "summary", "payload", "editable", "policy", "timeout_s", "on_reject"],
  end: ["id", "type", "output"],
};

export interface ValidateOptions {
  /** Tool names the service can resolve. When given, `spec.tools` entries must be in it. */
  knownTools?: Iterable<string>;
}

function walkStrings(value: unknown, path: string, visit: (path: string, text: string) => void): void {
  if (typeof value === "string") visit(path, value);
  else if (Array.isArray(value)) value.forEach((v, i) => walkStrings(v, `${path}[${i}]`, visit));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walkStrings(v, `${path}.${k}`, visit);
}

/**
 * The structural checks of the service's spec validation, run in the browser for instant feedback (and by the
 * offline mock): shape, step references, templates, guardrails and graph warnings. The service stays the authority.
 */
export function validateSpec(doc: unknown, options: ValidateOptions = {}): SpecIssue[] {
  const issues: SpecIssue[] = [];
  const err = (path: string, message: string, code?: string) => issues.push({ path, message, severity: "error", code, source: "local" });
  const warn = (path: string, message: string, code?: string) => issues.push({ path, message, severity: "warning", code, source: "local" });

  const root = asRecord(doc);
  if (!root) {
    err("<document>", "the spec must be a mapping", "type");
    return issues;
  }
  for (const key of Object.keys(root)) {
    if (!["apiVersion", "kind", "metadata", "spec"].includes(key)) err(key, "Extra inputs are not permitted", "extra_forbidden");
  }
  if (root.apiVersion !== API_VERSION) err("apiVersion", `must be '${API_VERSION}'`, "literal_error");
  if (root.kind !== "Agent") err("kind", "must be 'Agent'", "literal_error");
  const meta = asRecord(root.metadata);
  if (!meta) err("metadata", "Field required", "missing");
  else {
    if (typeof meta.id !== "string") err("metadata.id", "Field required", "missing");
    else if (!SLUG.test(meta.id)) err("metadata.id", "String should match pattern '^[a-z0-9-]{3,48}$'", "string_pattern_mismatch");
    if (typeof meta.name !== "string" || !meta.name.trim()) err("metadata.name", "Field required", "missing");
  }
  const spec = asRecord(root.spec);
  if (!spec) {
    err("spec", "Field required", "missing");
    return issues;
  }
  const workflow = asRecord(spec.workflow);
  if (!workflow) {
    err("spec.workflow", "Field required", "missing");
    return issues;
  }
  if (typeof workflow.start !== "string" || !workflow.start) err("spec.workflow.start", "Field required", "missing");
  if (!Array.isArray(workflow.steps)) {
    err("spec.workflow.steps", "Field required", "missing");
    return issues;
  }
  const base = "spec.workflow";
  const steps = workflow.steps as unknown[];

  // shape of each step ----------------------------------------------------------------------------------------
  const shapeOk: boolean[] = [];
  steps.forEach((raw, i) => {
    const sp = `${base}.steps[${i}]`;
    const s = asRecord(raw);
    if (!s) {
      err(sp, "Input should be a valid dictionary", "dict_type");
      shapeOk.push(false);
      return;
    }
    if (typeof s.id !== "string" || !s.id) err(`${sp}.id`, "String should have at least 1 character", "string_too_short");
    if (!isStepType(s.type)) {
      err(`${sp}.type`, "Input tag must be one of 'llm', 'agent', 'tool', 'branch', 'approval', 'end'", "union_tag_invalid");
      shapeOk.push(false);
      return;
    }
    shapeOk.push(true);
    for (const key of Object.keys(s)) {
      if (!(ALLOWED_KEYS[s.type] as string[]).includes(key)) err(`${sp}.${key}`, "Extra inputs are not permitted", "extra_forbidden");
    }
    const need = (key: string, ok: boolean) => {
      if (!ok) err(`${sp}.${key}`, "Field required", "missing");
    };
    if (s.type === "llm" || s.type === "agent") need("prompt", typeof s.prompt === "string" && s.prompt.length > 0);
    if (s.type === "tool") need("tool", typeof s.tool === "string" && s.tool.length > 0);
    if (s.type === "branch") {
      need("cases", Array.isArray(s.cases));
      need("default", typeof s.default === "string" && s.default.length > 0);
      if (Array.isArray(s.cases)) {
        s.cases.forEach((c, j) => {
          const rec = asRecord(c);
          if (!rec || typeof rec.when !== "string" || !rec.when) err(`${sp}.cases[${j}].when`, "Field required", "missing");
          if (!rec || typeof rec.next !== "string" || !rec.next) err(`${sp}.cases[${j}].next`, "Field required", "missing");
        });
      }
    }
    if (s.type === "approval") need("title", typeof s.title === "string" && s.title.length > 0);
    if (s.type === "tool" && s.on_error !== undefined && s.on_error !== "fail" && s.on_error !== "continue") {
      err(`${sp}.on_error`, "Input should be 'fail' or 'continue'", "literal_error");
    }
  });

  // ids and targets -------------------------------------------------------------------------------------------------
  const ids = steps.map((s) => (asRecord(s)?.id as string | undefined) ?? "");
  const seen = new Set<string>();
  ids.forEach((id, i) => {
    if (!id) return;
    if (seen.has(id)) err(`${base}.steps[${i}].id`, `duplicate step id '${id}'`, "DUPLICATE_STEP");
    seen.add(id);
  });
  const idset = new Set(ids.filter(Boolean));
  if (typeof workflow.start === "string" && workflow.start && !idset.has(workflow.start)) {
    err(`${base}.start`, `start step '${workflow.start}' does not exist`, "UNKNOWN_STEP");
  }
  if (!steps.some((s) => asRecord(s)?.type === "end")) err(`${base}.steps`, "the workflow needs at least one 'end' step", "NO_END");

  steps.forEach((raw, i) => {
    const s = asRecord(raw);
    if (!s || !shapeOk[i]) return;
    const sp = `${base}.steps[${i}]`;
    if (s.type === "branch") {
      if (Array.isArray(s.cases)) {
        s.cases.forEach((c, j) => {
          const next = asRecord(c)?.next;
          if (typeof next === "string" && next && !idset.has(next)) err(`${sp}.cases[${j}].next`, `unknown step '${next}'`, "UNKNOWN_STEP");
        });
      }
      if (typeof s.default === "string" && s.default && !idset.has(s.default)) err(`${sp}.default`, `unknown step '${s.default}'`, "UNKNOWN_STEP");
    } else if (s.type !== "end") {
      const next = s.next;
      if (typeof next === "string" && next && !idset.has(next)) err(`${sp}.next`, `unknown step '${next}'`, "UNKNOWN_STEP");
      if ((next === undefined || next === null || next === "") && i + 1 >= steps.length) {
        err(`${sp}.next`, "the last step must be an 'end' step or name a next step", "MISSING_NEXT");
      }
      if (s.type === "approval" && typeof s.on_reject === "string" && s.on_reject && !idset.has(s.on_reject)) {
        err(`${sp}.on_reject`, `unknown step '${s.on_reject}'`, "UNKNOWN_STEP");
      }
    }
  });

  // tools -------------------------------------------------------------------------------------------------------------
  const toolList = Array.isArray(spec.tools) ? spec.tools : [];
  const named = new Set<string>();
  let openTools = false;
  toolList.forEach((t, i) => {
    if (typeof t === "string") {
      if (t.startsWith("mcp://")) openTools = true;
      else named.add(t);
    } else if (asRecord(t) && typeof asRecord(t)?.toolkit === "string") {
      openTools = true;
      err(`spec.tools[${i}]`, `connector '${String(asRecord(t)?.toolkit)}' is not available: spec agents use the built-in tool types only`, "CONNECTOR_NOT_AVAILABLE");
    } else err(`spec.tools[${i}]`, "Input should be a valid string", "string_type");
  });
  if (options.knownTools) {
    const known = new Set(options.knownTools);
    toolList.forEach((t, i) => {
      if (typeof t === "string" && !t.startsWith("mcp://") && !known.has(t)) err(`spec.tools[${i}]`, `unknown tool '${t}'`, "UNKNOWN_TOOL");
    });
  }
  steps.forEach((raw, i) => {
    const s = asRecord(raw);
    if (!s || !shapeOk[i]) return;
    const sp = `${base}.steps[${i}]`;
    if (s.type === "tool" && typeof s.tool === "string" && s.tool && !openTools && !named.has(s.tool)) {
      err(`${sp}.tool`, `tool '${s.tool}' is not listed in spec.tools`, "UNKNOWN_TOOL");
    }
    if (s.type === "agent" && Array.isArray(s.tools) && !openTools) {
      s.tools.forEach((t, j) => {
        if (typeof t === "string" && !named.has(t)) err(`${sp}.tools[${j}]`, `tool '${t}' is not listed in spec.tools`, "UNKNOWN_TOOL");
      });
    }
  });

  // limits, budget, guardrails ------------------------------------------------------------------------------------------
  const limits = asRecord(spec.limits);
  if (limits) {
    if (limits.max_steps !== undefined && (typeof limits.max_steps !== "number" || limits.max_steps < 1 || limits.max_steps > 200)) {
      err("spec.limits.max_steps", "Input should be between 1 and 200", "range");
    }
    if (limits.timeout_s !== undefined && (typeof limits.timeout_s !== "number" || limits.timeout_s < 1 || limits.timeout_s > 3600)) {
      err("spec.limits.timeout_s", "Input should be between 1 and 3600", "range");
    }
  }
  const budget = asRecord(spec.budget);
  if (budget && Array.isArray(budget.windows)) {
    budget.windows.forEach((w, i) => {
      const scope = asRecord(w)?.scope;
      if (typeof scope !== "string" || !SCOPE.test(scope)) err(`spec.budget.windows[${i}].scope`, "must be agent, key, principal or claim:<name>", "BUDGET_SCOPE");
    });
  }
  if (budget && budget.warn_at !== undefined && (typeof budget.warn_at !== "number" || budget.warn_at <= 0 || budget.warn_at > 1)) {
    err("spec.budget.warn_at", "Input should be greater than 0 and at most 1", "range");
  }
  const guardrails = asRecord(spec.guardrails);
  if (guardrails) {
    for (const key of Object.keys(guardrails)) {
      if (!(GUARDRAIL_PLACEMENTS as string[]).includes(key)) err(`spec.guardrails.${key}`, "Extra inputs are not permitted", "extra_forbidden");
    }
    for (const placement of GUARDRAIL_PLACEMENTS) {
      const list = guardrails[placement];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        err(`spec.guardrails.${placement}`, "Input should be a valid list", "list_type");
        continue;
      }
      list.forEach((g, i) => {
        const name = asRecord(g)?.name;
        if (typeof name !== "string") err(`spec.guardrails.${placement}[${i}].name`, "Field required", "missing");
        else if (!GUARDRAIL_NAMES.includes(name)) {
          err(`spec.guardrails.${placement}[${i}].name`, `unknown guardrail '${name}' (catalog: ${[...GUARDRAIL_NAMES].sort().join(", ")})`, "UNKNOWN_GUARDRAIL");
        }
      });
    }
  }

  // templates and policies ------------------------------------------------------------------------------------------------
  const inputSchema = spec.input_schema;
  if (inputSchema !== undefined && !asRecord(inputSchema)) err("spec.input_schema", "not a valid JSON Schema: schema must be an object", "INPUT_SCHEMA");

  const refsByStep = new Map<string, Set<string>>();
  const checkTemplates = (path: string, value: unknown, found: Array<[string, string]>) => {
    walkStrings(value, path, (p, text) => {
      const problem = checkTemplate(text);
      if (problem) {
        err(p, problem, "TEMPLATE_SYNTAX");
        return;
      }
      for (const full of referencedPaths(text)) {
        const rootName = full.split(".")[0] as string;
        if (!ROOTS.has(rootName)) {
          err(p, `template uses unknown variable '${rootName}' (available: ${[...ROOTS].sort().join(", ")})`, "UNKNOWN_VARIABLE");
        }
      }
      found.push([p, text]);
    });
  };
  const policyChecks = (path: string, policy: unknown) => {
    const rec = asRecord(policy);
    if (!rec) return;
    const rules = Array.isArray(rec.rules) ? rec.rules : [];
    rules.forEach((rule, i) => {
      const r = asRecord(rule);
      const rp = `${path}.rules[${i}]`;
      if (!r) return;
      if (typeof r.when !== "string") err(`${rp}.when`, "Field required", "missing");
      else checkTemplates(`${rp}.when`, r.when, []);
      const outcomes = [r.require !== undefined, r.allow !== undefined, r.deny !== undefined].filter(Boolean).length;
      if (outcomes !== 1) err(rp, "a rule needs exactly one of require, allow or deny", "POLICY_RULE");
    });
    const def = rec.default;
    if (def !== undefined && def !== "allow") {
      const d = asRecord(def);
      if (!(d && Object.keys(d).length === 1 && ("deny" in d || "require" in d))) err(`${path}.default`, "must be 'allow', {deny: reason} or {require: {...}}", "POLICY_DEFAULT");
    }
  };

  steps.forEach((raw, i) => {
    const s = asRecord(raw);
    if (!s || !shapeOk[i] || typeof s.id !== "string") return;
    const sp = `${base}.steps[${i}]`;
    const found: Array<[string, string]> = [];
    switch (s.type) {
      case "llm":
      case "agent":
        checkTemplates(`${sp}.prompt`, s.prompt, found);
        if (s.system) checkTemplates(`${sp}.system`, s.system, found);
        break;
      case "tool":
        checkTemplates(`${sp}.args`, s.args, found);
        policyChecks(`${sp}.approval`, s.approval);
        break;
      case "branch":
        if (Array.isArray(s.cases)) s.cases.forEach((c, j) => checkTemplates(`${sp}.cases[${j}].when`, asRecord(c)?.when, found));
        break;
      case "approval":
        checkTemplates(`${sp}.title`, s.title, found);
        checkTemplates(`${sp}.summary`, s.summary, found);
        checkTemplates(`${sp}.payload`, s.payload, found);
        policyChecks(`${sp}.policy`, s.policy);
        break;
      case "end":
        checkTemplates(`${sp}.output`, s.output, found);
        break;
    }
    const refs = new Set<string>();
    for (const [p, text] of found) {
      for (const ref of referencedSteps(text)) {
        if (!idset.has(ref)) err(p, `template reads steps.${ref}, which is not a step of this workflow`, "UNKNOWN_STEP");
        else refs.add(ref);
      }
    }
    refsByStep.set(s.id, refs);
  });
  policyChecks("spec.approvals.policy", asRecord(spec.approvals)?.policy);
  if (typeof spec.instructions === "string") checkTemplates("spec.instructions", spec.instructions, []);

  // graph warnings -------------------------------------------------------------------------------------------------------------
  if (typeof workflow.start === "string" && idset.has(workflow.start)) {
    const edges = edgesOfDocument(doc).filter((e) => idset.has(e.target));
    const reachable = reachableFrom(workflow.start, edges);
    ids.forEach((id, i) => {
      if (id && !reachable.has(id)) warn(`${base}.steps[${i}]`, `step '${id}' is unreachable from '${workflow.start as string}'`, "UNREACHABLE");
    });
    // cycles
    const adj = new Map<string, string[]>();
    for (const e of edges) adj.set(e.source, [...(adj.get(e.source) ?? []), e.target]);
    const colour = new Map<string, number>();
    const reported = new Set<string>();
    const dfs = (node: string, path: string[]) => {
      colour.set(node, 1);
      for (const nxt of adj.get(node) ?? []) {
        if (!colour.get(nxt)) dfs(nxt, [...path, node]);
        else if (colour.get(nxt) === 1) {
          const at = path.indexOf(nxt);
          const cycle = at >= 0 ? [...path.slice(at), node, nxt] : [node, nxt];
          const key = [...new Set(cycle)].sort().join("->");
          if (!reported.has(key)) {
            reported.add(key);
            warn(`${base}.steps`, `cycle: ${cycle.join(" -> ")}`, "CYCLE");
          }
        }
      }
      colour.set(node, 2);
    };
    dfs(workflow.start, []);
    // reads of steps.<id> that do not precede on every path
    ids.forEach((id, i) => {
      if (!id || !reachable.has(id)) return;
      const before = new Set(stepsBefore(id, workflow.start as string, edges));
      for (const ref of [...(refsByStep.get(id) ?? [])].sort()) {
        if (!before.has(ref)) warn(`${base}.steps[${i}]`, `step '${id}' reads steps.${ref}, which does not precede it on every path`, "STEP_ORDER");
      }
    });
  }
  return issues;
}

/** Maps an issue path such as `spec.workflow.steps[2].cases[0].when` to the id of the step it belongs to. */
export function stepIdOfPath(path: string, doc: unknown): string | null {
  const m = /^spec\.workflow\.steps\[(\d+)\]/.exec(path);
  if (!m) return null;
  const spec = asRecord(asRecord(doc)?.spec);
  const steps = asRecord(spec?.workflow)?.steps;
  if (!Array.isArray(steps)) return null;
  const id = asRecord(steps[Number(m[1])])?.id;
  return typeof id === "string" ? id : null;
}

/** Service issue paths may use dots for indexes (`steps.2.next`); the editor reads `steps[2].next`. */
export function normalizeIssuePath(path: string): string {
  return path.replace(/\.(\d+)(?=\.|$)/g, "[$1]");
}
