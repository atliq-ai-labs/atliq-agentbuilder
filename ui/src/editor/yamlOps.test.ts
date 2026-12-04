import { describe, expect, it } from "vitest";
import { APPROVAL_DEMO } from "../mock/specs";
import { edgesOfDocument } from "../spec/graph";
import { validateSpec } from "../spec/validate";
import { addCase, addStep, clearPositions, connect, deletePath, disconnect, duplicateStep, moveCase, parseText, removeCase, removeStep, renameStep, setPath, setPositions, setStepField, stepIds, toYamlText } from "./yamlOps";

const BASE = `# A small agent used by the tests.
apiVersion: atliq.agentbuilder/v1
kind: Agent
metadata:
  id: demo-agent
  name: Demo agent   # shown in the list
spec:
  model: default
  instructions: |
    Be brief.
  tools: [lookup_order]
  workflow:
    start: lookup
    steps:
      # fetch the order first
      - {id: lookup, type: tool, tool: lookup_order, args: {order_id: "{{ input.order_id }}"}, next: done}
      - {id: done, type: end, output: {status: ok}}
`;

const json = (text: string) => parseText(text).json as { spec: { workflow: { start: string; steps: Record<string, unknown>[] }; ui?: { positions?: Record<string, { x: number; y: number }> } } };

describe("yaml operations keep what they do not touch", () => {
  it("preserves comments and flow styles when a field of another step changes", () => {
    const next = setStepField(BASE, "done", ["output", "status"], "finished");
    expect(next).toContain("# A small agent used by the tests.");
    expect(next).toContain("# shown in the list");
    expect(next).toContain("# fetch the order first");
    expect(next).toContain("{id: lookup, type: tool, tool: lookup_order, args: {order_id: \"{{ input.order_id }}\"}, next: done}");
    expect(json(next).spec.workflow.steps[1]).toMatchObject({ output: { status: "finished" } });
  });

  it("returns the text unchanged when nothing changes", () => {
    expect(setStepField(BASE, "done", ["output", "status"], "ok")).toBe(BASE);
    expect(setPositions(BASE, {})).toBe(BASE);
    expect(connect(BASE, "lookup", "next", "done")).toBe(BASE);
  });

  it("refuses to edit text that does not parse", () => {
    const broken = "spec: [unclosed";
    expect(setPath(broken, ["spec", "model"], "x")).toBe(broken);
    expect(addStep(broken, "llm").text).toBe(broken);
  });

  it("writes multi-line strings as block literals", () => {
    const next = setPath(BASE, ["spec", "instructions"], "Line one.\nLine two.");
    expect(next).toMatch(/instructions: \|/);
    expect((parseText(next).json as { spec: { instructions: string } }).spec.instructions).toBe("Line one.\nLine two.\n".trimEnd());
  });

  it("prunes empty parents when a value is removed", () => {
    const withBudget = setPath(BASE, ["spec", "budget", "max_cost"], 1);
    expect(withBudget).toContain("budget:");
    const without = deletePath(withBudget, ["spec", "budget", "max_cost"]);
    expect(without).not.toContain("budget");
  });
});

describe("steps", () => {
  it("adds steps with unique ids and makes the first one the start step", () => {
    let text = `apiVersion: atliq.agentbuilder/v1\nkind: Agent\nmetadata: {id: blank-agent, name: Blank}\nspec:\n  workflow:\n    steps: []\n`;
    const a = addStep(text, "llm");
    text = a.text;
    expect(a.id).toBe("llm_1");
    expect(json(text).spec.workflow.start).toBe("llm_1");
    const b = addStep(text, "llm");
    expect(b.id).toBe("llm_2");
    const c = addStep(b.text, "end", { position: { x: 400.4, y: 120.6 } });
    expect(c.id).toBe("end_1");
    expect(json(c.text).spec.workflow.start).toBe("llm_1");
    expect(json(c.text).spec.ui?.positions?.end_1).toEqual({ x: 400, y: 121 });
    expect(stepIds(parseText(c.text).doc)).toEqual(["llm_1", "llm_2", "end_1"]);
  });

  it("connects handles: next, branch cases, default and on_reject", () => {
    let t = BASE;
    t = addStep(t, "branch", { id: "route" }).text;
    t = addStep(t, "approval", { id: "approve" }).text;
    t = connect(t, "lookup", "next", "route");
    t = connect(t, "route", "case-0", "approve");
    t = connect(t, "route", "default", "done");
    t = connect(t, "approve", "next", "done");
    t = connect(t, "approve", "on_reject", "done");
    const edges = edgesOfDocument(json(t));
    const find = (source: string, handle: string) => edges.find((e) => e.source === source && e.handle === handle)?.target;
    expect(find("lookup", "next")).toBe("route");
    expect(find("route", "case-0")).toBe("approve");
    expect(find("route", "default")).toBe("done");
    expect(find("approve", "next")).toBe("done");
    expect(find("approve", "on_reject")).toBe("done");
    // reconnecting replaces the target
    t = connect(t, "lookup", "next", "done");
    expect(edgesOfDocument(json(t)).find((e) => e.source === "lookup")?.target).toBe("done");
    // disconnecting clears branch targets and removes plain ones
    t = disconnect(t, "route", "case-0");
    expect((json(t).spec.workflow.steps.find((s) => s.id === "route") as { cases: { next: string }[] }).cases[0]?.next).toBe("");
    t = disconnect(t, "approve", "on_reject");
    expect(json(t).spec.workflow.steps.find((s) => s.id === "approve")).not.toHaveProperty("on_reject");
  });

  it("removes a step and every reference to it", () => {
    let t = addStep(BASE, "llm", { id: "mid", position: { x: 10, y: 10 } }).text;
    t = connect(t, "lookup", "next", "mid");
    t = connect(t, "mid", "next", "done");
    t = removeStep(t, "mid");
    const doc = json(t);
    expect(doc.spec.workflow.steps.map((s) => s.id)).toEqual(["lookup", "done"]);
    expect(doc.spec.workflow.steps[0]).not.toHaveProperty("next");
    expect(t).not.toContain("mid");
    expect(t).not.toContain("positions");
    // removing the start step moves start to the first remaining step
    const noStart = removeStep(BASE, "lookup");
    expect(json(noStart).spec.workflow.start).toBe("done");
  });

  it("duplicates a step without its connections, offset from the original", () => {
    let t = setPositions(BASE, { lookup: { x: 100, y: 100 } });
    const dup = duplicateStep(t, "lookup");
    t = dup.text;
    expect(dup.id).toBe("lookup_copy");
    const copy = json(t).spec.workflow.steps.find((s) => s.id === "lookup_copy");
    expect(copy).toMatchObject({ type: "tool", tool: "lookup_order" });
    expect(copy).not.toHaveProperty("next");
    expect(json(t).spec.ui?.positions?.lookup_copy).toEqual({ x: 148, y: 172 });
    expect(duplicateStep(t, "lookup").id).toBe("lookup_copy_2");
  });

  it("renames a step across ids, targets, positions and templates", () => {
    let t = setPositions(APPROVAL_DEMO, { lookup: { x: 0, y: 0 } });
    t = renameStep(t, "lookup", "fetch_order");
    const doc = parseText(t).json as { spec: { workflow: { start: string; steps: Record<string, unknown>[] }; ui: { positions: Record<string, unknown> } } };
    expect(doc.spec.workflow.start).toBe("fetch_order");
    expect(doc.spec.ui.positions).toHaveProperty("fetch_order");
    expect(t).not.toMatch(/steps\.lookup\b/);
    expect(t).toContain("steps.fetch_order.output.total");
    expect(validateSpec(doc, { knownTools: ["lookup_order", "issue_refund"] }).filter((i) => i.severity === "error")).toEqual([]);
    // an existing id is refused
    expect(renameStep(t, "fetch_order", "classify")).toBe(t);
  });

  it("manages branch cases", () => {
    let t = addStep(BASE, "branch", { id: "route" }).text;
    t = addCase(t, "route", "{{ input.x > 1 }}");
    const cases = () => (json(t).spec.workflow.steps.find((s) => s.id === "route") as { cases: { when: string }[] }).cases.map((c) => c.when);
    expect(cases()).toEqual(["{{ true }}", "{{ input.x > 1 }}"]);
    t = moveCase(t, "route", 1, -1);
    expect(cases()).toEqual(["{{ input.x > 1 }}", "{{ true }}"]);
    t = removeCase(t, "route", 0);
    expect(cases()).toEqual(["{{ true }}"]);
  });

  it("stores positions only under spec.ui.positions and can clear them", () => {
    const t = setPositions(BASE, { lookup: { x: 10, y: 20 }, done: { x: 300, y: 20 } });
    expect(json(t).spec.ui?.positions).toEqual({ lookup: { x: 10, y: 20 }, done: { x: 300, y: 20 } });
    expect(t).toContain("positions:");
    expect(json(t).spec.workflow.steps).toEqual(json(BASE).spec.workflow.steps);
    const cleared = clearPositions(t);
    expect(cleared).not.toContain("positions");
    expect(cleared).not.toContain("ui:");
  });
});

describe("round trip", () => {
  it("dumps service JSON as readable YAML and parses back to the same document", () => {
    const original = parseText(APPROVAL_DEMO).json;
    const text = toYamlText(original);
    expect(text).toContain("workflow:");
    expect(text).toMatch(/output: \{status: refunded/);
    expect(parseText(text).json).toEqual(original);
  });

  it("an add, connect and remove sequence on the shipped example keeps it valid", () => {
    let t = APPROVAL_DEMO;
    t = addStep(t, "end", { id: "done_late" }).text;
    t = connect(t, "approve", "next", "done_late");
    t = connect(t, "approve", "next", "refund");
    t = removeStep(t, "done_late");
    expect(parseText(t).json).toEqual(parseText(APPROVAL_DEMO).json);
    expect(t).toContain("# Fetch the order first");
  });
});
