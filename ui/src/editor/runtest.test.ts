import { describe, expect, it } from "vitest";
import type { RunEvent } from "../api/sse";
import { reduceRunEvents, statusesOf } from "./runtest";

const ev = (seq: number, type: string, data: Record<string, unknown>): RunEvent => ({ type, run_id: "run_1", seq, time: `2026-03-01T10:00:0${seq}Z`, ...data });

describe("reduceRunEvents", () => {
  it("tracks step status and the executing step through a run that pauses for approval", () => {
    const events = [
      ev(1, "run.status", { status: "queued" }),
      ev(2, "run.status", { status: "running" }),
      ev(3, "step.started", { step_id: "lookup", step_type: "tool" }),
      ev(4, "step.finished", { step_id: "lookup", step_type: "tool", output: { total: 8400 }, next: "approve" }),
      ev(5, "step.started", { step_id: "approve", step_type: "approval" }),
    ];
    let s = reduceRunEvents(events);
    expect(s.executingId).toBe("approve");
    expect(statusesOf(s)).toEqual({ lookup: "succeeded", approve: "running" });
    s = reduceRunEvents([...events, ev(6, "approval.requested", { approval_id: "apr_1" }), ev(7, "run.status", { status: "waiting_approval" })]);
    expect(statusesOf(s).approve).toBe("waiting");
    expect(s.executingId).toBeNull();
    expect(s.approvalIds).toEqual(["apr_1"]);
    expect(s.status).toBe("waiting_approval");
  });

  it("marks the failing step and keeps the error", () => {
    const s = reduceRunEvents([
      ev(1, "run.status", { status: "running" }),
      ev(2, "step.started", { step_id: "lookup", step_type: "tool" }),
      ev(3, "run.status", { status: "failed", error: { code: "TEMPLATE_ERROR", message: "boom", step_id: "lookup" } }),
    ]);
    expect(statusesOf(s)).toEqual({ lookup: "failed" });
    expect(s.error?.code).toBe("TEMPLATE_ERROR");
    expect(s.executingId).toBeNull();
  });

  it("collects the output of a succeeded run and guardrail notes", () => {
    const s = reduceRunEvents([
      ev(1, "run.status", { status: "running" }),
      ev(2, "guardrail.checked", { guardrail: "pii", placement: "input", action: "redact", tripwire: false, reason: "1 email address" }),
      ev(3, "step.started", { step_id: "done", step_type: "end" }),
      ev(4, "step.finished", { step_id: "done", step_type: "end", output: { ok: true }, next: null }),
      ev(5, "run.status", { status: "succeeded" }),
    ]);
    expect(s.output).toEqual({ ok: true });
    expect(s.notes[0]?.text).toContain("pii on input: redact");
  });
});
