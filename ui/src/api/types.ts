// Friendly names for the generated schema types, plus the document types the console works with.
import type * as S from "./schema";

export type Agent = S.AgentRecord;
export type AgentVersion = S.AgentVersionRecord;
export type Approval = S.ApprovalRecord;
export type ApprovalDecision = S.DecisionEntry;
export type BudgetWindow = S.BudgetWindow;
export type ModelInfo = S.ModelInfo;
export type PolicyOutcome = S.PolicyOutcome;
export type Project = S.ProjectRecord;
export type ProjectVersion = S.ProjectVersionRecord;
export type Run = S.RunRecord;
export type RunStep = S.RunStepRecord;
export type ToolCall = S.ToolCallRecord;
export type ModelCall = S.ModelCallRecord;
export type Tool = S.ToolRecord;
export type ToolInput = S.ToolIn;
export type ToolTestResult = S.ToolTestResult;
export type SecretInfo = S.SecretInfo;
export type Session = S.SessionInfo;
export type Issue = S.Issue;
export type ValidationResult = S.ValidationResult;
export type VersionInfo = S.VersionInfo;
export type Page<T> = { data: T[]; next_cursor?: string | null };

export type RunStatus = S.RunRecord["status"];
export type StepStatus = S.RunStepRecord["status"];
export type ApprovalStatus = S.ApprovalRecord["status"];
export type BuildStatus = S.ProjectVersionRecord["status"];
export type ToolType = S.ToolRecord["type"];
export type DecisionKind = S.DecisionIn["decision"];

export const RUN_STATUSES: RunStatus[] = ["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled"];
export const ACTIVE_RUN_STATUSES: RunStatus[] = ["queued", "running", "waiting_approval"];
export const TERMINAL_RUN_STATUSES: RunStatus[] = ["succeeded", "failed", "cancelled"];

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

/** Structured error stored on a run: `{code, message, details}`. */
export interface RunError {
  code?: string;
  message?: string;
  details?: unknown;
  step_id?: string;
}

export function runError(run: Pick<Run, "error">): RunError | null {
  const e = run.error;
  if (!e || typeof e !== "object") return null;
  return e as RunError;
}

/** A principal as stored on a run. */
export interface Principal {
  id: string;
  roles: string[];
  claims: Record<string, unknown>;
}

export function principalOf(run: Pick<Run, "principal">): Principal | null {
  const p = run.principal;
  if (!p || typeof p !== "object" || typeof (p as { id?: unknown }).id !== "string") return null;
  const rec = p as { id: string; roles?: unknown; claims?: unknown };
  return {
    id: rec.id,
    roles: Array.isArray(rec.roles) ? rec.roles.filter((r): r is string => typeof r === "string") : [],
    claims: rec.claims && typeof rec.claims === "object" ? (rec.claims as Record<string, unknown>) : {},
  };
}
