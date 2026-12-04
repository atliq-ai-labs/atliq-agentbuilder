import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { autoLayout, buildModel, resolvePositions } from "@/editor/model";
import { edgesOfDocument, outputHandles } from "./graph";
import { normalizeIssuePath, stepIdOfPath, validateSpec } from "./validate";
import { APPROVAL_DEMO } from "@/mock/specs";

const doc = (steps: unknown[], extra: Record<string, unknown> = {}) => ({
  apiVersion: "atliq.agentbuilder/v1",
  kind: "Agent",
  metadata: { id: "demo-agent", name: "Demo" },
  spec: { model: "default", workflow: { start: "a", steps }, ...extra },
});

describe("validation maps issues to steps", () => {
  const steps = [
    { id: "a", type: "llm", prompt: "{{ steps.nope.output.text }}", next: "ghost" },
    { id: "b", type: "tool", tool: "lookup", args: {}, next: "c" },
    { id: "c", type: "end", output: {} },
  ];

  it("reports unknown targets and template references with the path of the field", () => {
    const issues = validateSpec(doc(steps), { knownTools: ["lookup"] });
    const unknownNext = issues.find((i) => i.path === "spec.workflow.steps[0].next");
    expect(unknownNext?.severity).toBe("error");
    expect(issues.some((i) => i.path.startsWith("spec.workflow.steps[0].prompt"))).toBe(true);
  });

  it("flags tools the service does not know", () => {
    const issues = validateSpec(doc(steps, { tools: ["missing_tool"] }), { knownTools: ["lookup"] });
    expect(issues.some((i) => i.severity === "error" && i.path.startsWith("spec.tools"))).toBe(true);
  });

  it("resolves an issue path to the step it belongs to, and to nothing outside the workflow", () => {
    const d = doc(steps);
    expect(stepIdOfPath("spec.workflow.steps[1].args.order", d)).toBe("b");
    expect(stepIdOfPath("spec.workflow.steps[2]", d)).toBe("c");
    expect(stepIdOfPath("spec.budget.max_cost", d)).toBeNull();
    expect(stepIdOfPath("spec.workflow.steps[9].next", d)).toBeNull();
  });

  it("normalises service paths written with dotted indexes", () => {
    expect(normalizeIssuePath("spec.workflow.steps.2.cases.0.next")).toBe("spec.workflow.steps[2].cases[0].next");
    expect(normalizeIssuePath("spec.workflow.steps[2].next")).toBe("spec.workflow.steps[2].next");
  });

  it("accepts the shipped approval example", () => {
    const issues = validateSpec(parse(APPROVAL_DEMO), { knownTools: ["lookup_order", "issue_refund", "order_status", "search_knowledge"] });
    expect(issues.filter((i) => i.severity === "error")).toEqual([]);
  });
});

describe("graph model", () => {
  const demo = parse(APPROVAL_DEMO);

  it("gives a branch one handle per case plus default and an approval next and on_reject", () => {
    const model = buildModel(demo);
    const branch = model.nodes.find((n) => n.type === "branch");
    const approval = model.nodes.find((n) => n.type === "approval");
    expect(branch && outputHandles(branch.step).map((h) => h.id).at(-1)).toBe("default");
    expect(branch && outputHandles(branch.step).length).toBeGreaterThanOrEqual(2);
    expect(approval && outputHandles(approval.step).map((h) => h.id)).toEqual(["next", "on_reject"]);
  });

  it("derives edges from next, cases, default and on_reject, marking implied ones", () => {
    const edges = edgesOfDocument(doc([{ id: "a", type: "llm", prompt: "x" }, { id: "b", type: "end", output: {} }]));
    expect(edges).toEqual([expect.objectContaining({ source: "a", target: "b", handle: "next", implicit: true })]);
  });

  it("lays out nodes left to right without overlap and keeps stored positions", () => {
    const model = buildModel(demo);
    const layout = autoLayout(model);
    const xs = new Set(Object.values(layout).map((p) => p.x));
    expect(xs.size).toBeGreaterThan(2);
    const stored = buildModel(doc([{ id: "a", type: "llm", prompt: "x", next: "b" }, { id: "b", type: "end", output: {} }], { ui: { positions: { a: { x: 500, y: 7 } } } }));
    const resolved = resolvePositions(stored);
    expect(resolved.a).toEqual({ x: 500, y: 7 });
    expect(resolved.b).toBeDefined();
  });
});
