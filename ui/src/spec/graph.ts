import { asRecord, stepsOf, type Step } from "./types";

/** An edge of the workflow graph, derived from `next`, branch cases, `default` and `on_reject`. */
export interface GraphEdge {
  id: string;
  source: string;
  /** `next`, `on_reject`, `default`, or `case-<index>`. */
  handle: string;
  target: string;
  label?: string;
  /** The edge exists only because a step with no `next` runs the following step in the list. */
  implicit?: boolean;
}

export const HANDLE_NEXT = "next";
export const HANDLE_REJECT = "on_reject";
export const HANDLE_DEFAULT = "default";
export const caseHandle = (index: number): string => `case-${index}`;

export function caseIndexOf(handle: string): number | null {
  const m = /^case-(\d+)$/.exec(handle);
  return m ? Number(m[1]) : null;
}

/** Output handles of a step, in display order. `end` has none. */
export function outputHandles(step: Step): { id: string; label: string }[] {
  switch (step.type) {
    case "end":
      return [];
    case "branch": {
      const cases = Array.isArray(step.cases) ? step.cases : [];
      return [...cases.map((_c, i) => ({ id: caseHandle(i), label: `case ${i + 1}` })), { id: HANDLE_DEFAULT, label: "default" }];
    }
    case "approval":
      return [
        { id: HANDLE_NEXT, label: "next" },
        { id: HANDLE_REJECT, label: "on_reject" },
      ];
    default:
      return [{ id: HANDLE_NEXT, label: "next" }];
  }
}

/** The edges of a document, in step order. A missing `next` points at the next step of the list (as the engine does). */
export function edgesOfDocument(doc: unknown): GraphEdge[] {
  const steps = stepsOf(doc);
  const ids = steps.map((s) => String(s.id));
  const edges: GraphEdge[] = [];
  steps.forEach((step, index) => {
    const source = String(step.id);
    const push = (handle: string, target: unknown, label?: string, implicit?: boolean) => {
      if (typeof target !== "string" || !target) return;
      edges.push({ id: `${source}:${handle}`, source, handle, target, label, implicit });
    };
    switch (step.type) {
      case "end":
        return;
      case "branch": {
        const cases = Array.isArray(step.cases) ? step.cases : [];
        cases.forEach((c, i) => push(caseHandle(i), asRecord(c)?.next, `case ${i + 1}`));
        push(HANDLE_DEFAULT, step.default, "default");
        return;
      }
      case "approval": {
        const hasNext = typeof step.next === "string" && step.next;
        const implicitTarget = !hasNext && index + 1 < ids.length ? ids[index + 1] : undefined;
        if (hasNext) push(HANDLE_NEXT, step.next, "approved");
        else if (implicitTarget) push(HANDLE_NEXT, implicitTarget, "approved", true);
        push(HANDLE_REJECT, step.on_reject, "rejected");
        return;
      }
      default: {
        if (typeof step.next === "string" && step.next) push(HANDLE_NEXT, step.next);
        else if (index + 1 < ids.length) push(HANDLE_NEXT, ids[index + 1], undefined, true);
      }
    }
  });
  return edges;
}

/** Steps reachable from `start`. */
export function reachableFrom(start: string, edges: GraphEdge[]): Set<string> {
  const adj = new Map<string, string[]>();
  for (const e of edges) adj.set(e.source, [...(adj.get(e.source) ?? []), e.target]);
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop() as string;
    if (seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...(adj.get(cur) ?? []));
  }
  return seen;
}

/** The ids of steps that precede `target` on every path from `start` (used for autocomplete). */
export function stepsBefore(target: string, start: string, edges: GraphEdge[]): string[] {
  const nodes = new Set<string>([start]);
  for (const e of edges) {
    nodes.add(e.source);
    nodes.add(e.target);
  }
  const preds = new Map<string, string[]>();
  for (const e of edges) preds.set(e.target, [...(preds.get(e.target) ?? []), e.source]);
  const reachable = reachableFrom(start, edges);
  const universe = new Set(reachable);
  const before = new Map<string, Set<string>>();
  for (const n of reachable) before.set(n, n === start ? new Set() : new Set(universe));
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of reachable) {
      if (n === start) continue;
      const ps = (preds.get(n) ?? []).filter((p) => reachable.has(p));
      let next: Set<string>;
      if (!ps.length) next = new Set(universe);
      else {
        next = new Set(universe);
        for (const p of ps) {
          const withP = new Set([...(before.get(p) as Set<string>), p]);
          for (const x of [...next]) if (!withP.has(x)) next.delete(x);
        }
      }
      const prev = before.get(n) as Set<string>;
      if (next.size !== prev.size || [...next].some((x) => !prev.has(x))) {
        before.set(n, next);
        changed = true;
      }
    }
  }
  return [...(before.get(target) ?? [])];
}
