import { renderString } from "../lib/template";
import type { PolicySpec, RequireSpec } from "./types";

export interface PolicyResult {
  kind: "allow" | "deny" | "require";
  require?: RequireSpec;
  reason?: string;
  /** Index of the rule that matched, or null when the default applied. */
  ruleIndex: number | null;
  /** Per rule: did its condition hold (rules after the first match are still evaluated for display). */
  matches: (boolean | string)[];
}

function truthyResult(value: unknown): boolean {
  return value === true || (typeof value === "string" && value.toLowerCase() === "true") || (typeof value === "number" && value !== 0);
}

/**
 * Evaluates an approval policy the way the engine does: rules in order, first match wins, no match uses the
 * default. A missing name behaves like none, so a condition on an absent argument is simply false. `matches`
 * holds, per rule, `true`, `false`, or the error message of a condition that failed to evaluate.
 */
export function evaluatePolicy(policy: PolicySpec | undefined, vars: Record<string, unknown>): PolicyResult {
  const rules = policy?.rules ?? [];
  const matches: (boolean | string)[] = [];
  let first: { index: number } | null = null;
  rules.forEach((rule, i) => {
    let result: boolean | string = false;
    try {
      result = truthyResult(renderString(String(rule?.when ?? ""), vars, { lenient: true }));
    } catch (error) {
      result = error instanceof Error ? error.message : "could not evaluate";
    }
    matches.push(result);
    if (result === true && !first) first = { index: i };
  });
  if (first) {
    const index = (first as { index: number }).index;
    const rule = rules[index];
    if (rule?.require) return { kind: "require", require: rule.require, ruleIndex: index, matches };
    if (rule?.deny !== undefined) return { kind: "deny", reason: rule.deny, ruleIndex: index, matches };
    return { kind: "allow", ruleIndex: index, matches };
  }
  const def = policy?.default;
  if (def && typeof def === "object") {
    if ("deny" in def) return { kind: "deny", reason: def.deny, ruleIndex: null, matches };
    if ("require" in def) return { kind: "require", require: def.require, ruleIndex: null, matches };
  }
  return { kind: "allow", ruleIndex: null, matches };
}

/** "needs 1 approval from finance_lead, separation of duties, expires in 24 h" */
export function describeRequirement(req: RequireSpec | undefined): string {
  if (!req) return "needs approval";
  const count = req.count ?? 1;
  const roles = req.roles?.length ? ` from ${req.roles.join(" or ")}` : "";
  const parts = [`needs ${count} approval${count === 1 ? "" : "s"}${roles}`];
  if (req.separation_of_duties) parts.push("separation of duties");
  if (req.expires_in_s) parts.push(`expires in ${formatSeconds(req.expires_in_s)}`);
  return parts.join(", ");
}

export function formatSeconds(s: number): string {
  if (s % 86400 === 0) return `${s / 86400} day${s / 86400 === 1 ? "" : "s"}`;
  if (s % 3600 === 0) return `${s / 3600} h`;
  if (s % 60 === 0) return `${s / 60} min`;
  return `${s} s`;
}
