import type { StatusKey } from "@atliq/ui";
import type { RunEvent } from "../api/sse";
import type { RunStatus } from "../api/types";

export type NodeRunStatus = "running" | "waiting" | "succeeded" | "failed";

export interface StepRunState {
  id: string;
  type: string;
  status: NodeRunStatus;
  output?: unknown;
  startedAt?: string;
  finishedAt?: string;
  next?: string | null;
  error?: string;
}

export interface TestRunState {
  status: RunStatus | null;
  steps: StepRunState[];
  /** The step that is executing now (pulses on the canvas). */
  executingId: string | null;
  approvalIds: string[];
  error: { code?: string; message?: string } | null;
  output?: unknown;
  /** Guardrail checks and budget warnings, in order. */
  notes: { seq: number; kind: "guardrail" | "budget"; text: string; blocked?: boolean }[];
}

export const emptyRunState = (): TestRunState => ({ status: null, steps: [], executingId: null, approvalIds: [], error: null, notes: [] });

/** Folds the event stream of a run into per-step state for the canvas and the test panel. */
export function reduceRunEvents(events: RunEvent[]): TestRunState {
  const state = emptyRunState();
  const find = (id: string) => state.steps.find((s) => s.id === id);
  let last: StepRunState | undefined;
  for (const e of events) {
    switch (e.type) {
      case "run.status": {
        const status = e.status as RunStatus;
        state.status = status;
        if (status === "failed") {
          const err = (e.error ?? null) as { code?: string; message?: string; step_id?: string } | null;
          state.error = err;
          const failing = (err?.step_id && find(err.step_id)) || last;
          if (failing && (failing.status === "running" || failing.status === "waiting")) {
            failing.status = "failed";
            failing.error = err?.message;
          }
        }
        if (status === "cancelled") for (const s of state.steps) if (s.status === "running" || s.status === "waiting") s.status = "failed";
        if (status === "succeeded" || status === "failed" || status === "cancelled") state.executingId = null;
        if (status === "waiting_approval") state.executingId = null;
        break;
      }
      case "step.started": {
        const id = String(e.step_id);
        const existing = find(id);
        const row: StepRunState = existing ?? { id, type: String(e.step_type ?? ""), status: "running" };
        row.status = "running";
        row.startedAt = e.time;
        if (!existing) state.steps.push(row);
        last = row;
        state.executingId = id;
        break;
      }
      case "step.finished": {
        const row = find(String(e.step_id));
        if (row) {
          row.status = "succeeded";
          row.output = e.output;
          row.finishedAt = e.time;
          row.next = (e.next as string | null | undefined) ?? null;
        }
        if (state.executingId === e.step_id) state.executingId = null;
        break;
      }
      case "approval.requested": {
        state.approvalIds.push(String(e.approval_id));
        if (last && last.status === "running") last.status = "waiting";
        state.executingId = null;
        break;
      }
      case "approval.decided": {
        if (last && last.status === "waiting") last.status = "running";
        break;
      }
      case "guardrail.checked":
        state.notes.push({ seq: e.seq, kind: "guardrail", text: `${String(e.guardrail)} on ${String(e.placement).replace("_", " ")}: ${String(e.action)}${e.reason ? ` (${String(e.reason)})` : ""}`, blocked: e.tripwire === true });
        break;
      case "budget.warning":
        state.notes.push({ seq: e.seq, kind: "budget", text: `Budget warning: ${String(e.kind)} at ${String(e.used)} of ${String(e.limit)}` });
        break;
    }
  }
  const final = state.status;
  if (final === "succeeded") {
    const lastEnd = [...state.steps].reverse().find((s) => s.type === "end");
    state.output = lastEnd?.output;
  }
  return state;
}

export function toNodeStatus(status: NodeRunStatus): StatusKey {
  return status === "waiting" ? "waiting" : status;
}

export function statusesOf(state: TestRunState): Record<string, StatusKey> {
  const out: Record<string, StatusKey> = {};
  for (const s of state.steps) out[s.id] = toNodeStatus(s.status);
  return out;
}
