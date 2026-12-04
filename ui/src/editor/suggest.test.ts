import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { APPROVAL_DEMO } from "../mock/specs";
import { edgesOfDocument } from "../spec/graph";
import { readableSteps, suggest, tokenAt, type SuggestContext } from "./suggest";

const doc = parse(APPROVAL_DEMO);
const ctx = (stepId: string): SuggestContext => ({
  inputSchema: doc.spec.input_schema,
  steps: readableSteps(doc, stepId, edgesOfDocument(doc), doc.spec.workflow.start),
});

describe("template autocomplete", () => {
  it("finds the variable under the caret inside an open expression", () => {
    expect(tokenAt("Refund {{ input.ord", 19)).toEqual({ start: 10, end: 19, prefix: "input.ord" });
    expect(tokenAt("Refund {{ input.order_id }} then", 29)).toBeNull();
    expect(tokenAt("no template here", 5)).toBeNull();
    expect(tokenAt("{{ ", 3)).toEqual({ start: 3, end: 3, prefix: "" });
    expect(tokenAt("{{ name | len", 13)).toBeNull();
  });

  it("suggests input properties from the input schema", () => {
    expect(suggest("input.", ctx("classify"))).toEqual(["input.message", "input.order_id"]);
    expect(suggest("input.ord", ctx("classify"))).toEqual(["input.order_id"]);
  });

  it("suggests the outputs of steps that precede the current step, with known keys", () => {
    const list = suggest("steps.", ctx("approve"));
    expect(list).toContain("steps.lookup");
    expect(list).toContain("steps.classify");
    expect(list).not.toContain("steps.refund");
    const keys = suggest("steps.classify.output.", ctx("approve"));
    expect(keys).toEqual(["steps.classify.output.wants_refund"]);
    expect(suggest("steps.lookup.out", ctx("classify"))).toContain("steps.lookup.output");
  });

  it("offers extra roots for policy rules", () => {
    const c: SuggestContext = { ...ctx("approve"), extra: [{ root: "payload", keys: ["amount"] }, { root: "tool" }] };
    expect(suggest("pay", c)).toEqual(["payload", "payload.amount"]);
    expect(suggest("to", c)).toEqual(["tool"]);
  });
});
