// The agent spec document, as far as the console edits it. Documents come from YAML written by people, so every
// reader of these types treats fields defensively; the service's validation is the authority.

export type StepType = "llm" | "agent" | "tool" | "branch" | "approval" | "end";
export const STEP_TYPES: StepType[] = ["llm", "agent", "tool", "branch", "approval", "end"];

export const STEP_LABELS: Record<StepType, string> = {
  llm: "LLM",
  agent: "Agent",
  tool: "Tool",
  branch: "Branch",
  approval: "Approval",
  end: "End",
};

export const STEP_HINTS: Record<StepType, string> = {
  llm: "One model call with a prompt; text or JSON out.",
  agent: "A model loop that may call tools until it answers.",
  tool: "Call a registered tool with arguments.",
  branch: "Route on conditions, one handle per case.",
  approval: "Pause for a human decision.",
  end: "Finish the run with an output.",
};

export interface OutputSpec {
  format?: "text" | "json";
  schema?: Record<string, unknown>;
}

export interface RequireSpec {
  roles?: string[];
  count?: number;
  separation_of_duties?: boolean;
  expires_in_s?: number;
  on_reject?: string;
  editable?: string[];
}

export interface PolicyRule {
  when: string;
  require?: RequireSpec;
  allow?: boolean;
  deny?: string;
}

export interface PolicySpec {
  rules?: PolicyRule[];
  default?: "allow" | { deny: string } | { require: RequireSpec };
}

export interface RetrySpec {
  max_attempts?: number;
  backoff_s?: number;
  retry_on?: string[];
}

export interface StepBase {
  id: string;
  type: StepType;
  next?: string | null;
  [key: string]: unknown;
}

export interface LlmStep extends StepBase {
  type: "llm";
  prompt?: string;
  system?: string;
  model?: string;
  temperature?: number;
  max_tokens?: number;
  history?: boolean;
  output?: OutputSpec;
}

export interface AgentStep extends StepBase {
  type: "agent";
  prompt?: string;
  tools?: string[];
  max_iterations?: number;
  system?: string;
  model?: string;
  history?: boolean;
  output?: OutputSpec;
}

export interface ToolStep extends StepBase {
  type: "tool";
  tool?: string;
  args?: Record<string, unknown>;
  timeout_s?: number;
  retry?: RetrySpec;
  on_error?: "fail" | "continue";
  approval?: PolicySpec;
}

export interface BranchCase {
  when: string;
  next: string;
}

export interface BranchStep extends StepBase {
  type: "branch";
  cases?: BranchCase[];
  default?: string;
}

export interface ApprovalStep extends StepBase {
  type: "approval";
  title?: string;
  summary?: string;
  payload?: Record<string, unknown>;
  editable?: string[];
  policy?: PolicySpec;
  timeout_s?: number;
  on_reject?: string;
}

export interface EndStep extends StepBase {
  type: "end";
  output?: unknown;
}

export type Step = LlmStep | AgentStep | ToolStep | BranchStep | ApprovalStep | EndStep;

export interface GuardrailRef {
  name: string;
  config?: Record<string, unknown>;
}

export type GuardrailPlacement = "input" | "output" | "tool_input" | "tool_output";
export const GUARDRAIL_PLACEMENTS: GuardrailPlacement[] = ["input", "output", "tool_input", "tool_output"];

export interface WindowSpec {
  scope: string;
  window?: "minute" | "hour" | "day" | "week" | "month" | "total";
  max_cost?: number;
  max_total_tokens?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  max_model_calls?: number;
}

export interface BudgetSpec {
  max_cost?: number;
  currency?: string;
  max_input_tokens?: number;
  max_output_tokens?: number;
  max_total_tokens?: number;
  max_model_calls?: number;
  max_tool_calls?: number;
  max_iterations?: number;
  max_seconds?: number;
  warn_at?: number;
  on_exceed?: "raise" | "stop" | "approve";
  windows?: WindowSpec[];
}

export interface Position {
  x: number;
  y: number;
}

export interface SpecDocument {
  apiVersion?: string;
  kind?: string;
  metadata?: { id?: string; name?: string; description?: string };
  spec?: {
    model?: string;
    instructions?: string;
    input_schema?: Record<string, unknown>;
    tools?: Array<string | { toolkit: string; config?: Record<string, unknown> }>;
    limits?: { max_steps?: number; timeout_s?: number };
    budget?: BudgetSpec;
    guardrails?: Partial<Record<GuardrailPlacement, GuardrailRef[]>>;
    approvals?: { policy?: PolicySpec };
    workflow?: { start?: string; steps?: Step[] };
    ui?: { positions?: Record<string, Position> };
  };
}

export const API_VERSION = "atliq.agentbuilder/v1";

/** A problem found in a document, with a path like `spec.workflow.steps[2].next`. */
export interface SpecIssue {
  path: string;
  message: string;
  severity: "error" | "warning";
  code?: string;
  /** Where it came from: the live checks in the browser or the service. */
  source?: "local" | "service" | "yaml";
}

export function isStepType(value: unknown): value is StepType {
  return typeof value === "string" && (STEP_TYPES as string[]).includes(value);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function stepsOf(doc: unknown): Step[] {
  const spec = asRecord(asRecord(doc)?.spec);
  const workflow = asRecord(spec?.workflow);
  const steps = workflow?.steps;
  return Array.isArray(steps) ? (steps.filter((s) => asRecord(s)) as Step[]) : [];
}
