import type { GuardrailPlacement } from "./types";

/** One option of a guardrail's `config`, described so the Guardrails panel can render a form for it. */
export type GuardrailField =
  | { key: string; label: string; kind: "select"; options: string[]; help?: string; default?: string }
  | { key: string; label: string; kind: "number"; help?: string; min?: number; max?: number; step?: number; default?: number }
  | { key: string; label: string; kind: "text"; help?: string; placeholder?: string }
  | { key: string; label: string; kind: "list"; help?: string; placeholder?: string; options?: string[] }
  | { key: string; label: string; kind: "switch"; help?: string; default?: boolean }
  | { key: string; label: string; kind: "json"; help?: string };

export interface GuardrailInfo {
  name: string;
  label: string;
  description: string;
  placements: GuardrailPlacement[];
  /** The guardrail calls a model: it counts against the budget. */
  usesModel?: boolean;
  fields: GuardrailField[];
}

/** The SDK's built-in guardrail catalog, as far as spec documents use it. */
export const GUARDRAIL_CATALOG: GuardrailInfo[] = [
  {
    name: "pii",
    label: "PII",
    description: "Finds personal identifiers and redacts them or stops the run.",
    placements: ["input", "output", "tool_input", "tool_output"],
    fields: [
      { key: "action", label: "Action", kind: "select", options: ["redact", "block"], default: "redact" },
      {
        key: "entities",
        label: "Entities",
        kind: "list",
        options: ["email", "phone", "card", "passport", "pan", "aadhaar", "ip"],
        help: "Leave empty to check every entity.",
      },
    ],
  },
  {
    name: "prompt_injection",
    label: "Prompt injection",
    description: "Scores text for instruction override and other injection patterns.",
    placements: ["input", "tool_output", "output"],
    usesModel: false,
    fields: [
      { key: "sensitivity", label: "Sensitivity", kind: "select", options: ["low", "medium", "high"], default: "medium" },
      { key: "mode", label: "Mode", kind: "select", options: ["heuristic", "llm"], default: "heuristic", help: "The llm mode calls a model and counts against the budget." },
      { key: "model", label: "Model alias", kind: "text", placeholder: "default" },
    ],
  },
  {
    name: "topic",
    label: "Topic",
    description: "Keeps the conversation inside allowed topics and outside denied ones.",
    placements: ["input", "output"],
    usesModel: true,
    fields: [
      { key: "allow", label: "Allowed topics", kind: "list", placeholder: "billing" },
      { key: "deny", label: "Denied topics", kind: "list", placeholder: "politics" },
      { key: "method", label: "Method", kind: "select", options: ["llm", "embedding"], default: "llm" },
      { key: "threshold", label: "Threshold", kind: "number", min: 0, max: 1, step: 0.05, default: 0.25 },
    ],
  },
  {
    name: "content_safety",
    label: "Content safety",
    description: "A model classifies the text and blocks flagged categories.",
    placements: ["input", "output"],
    usesModel: true,
    fields: [
      { key: "categories", label: "Categories", kind: "list", options: ["hate", "violence", "self_harm", "sexual", "harassment"] },
      { key: "threshold", label: "Threshold", kind: "number", min: 0, max: 1, step: 0.05, default: 0.5 },
      { key: "model", label: "Model alias", kind: "text", placeholder: "default" },
    ],
  },
  {
    name: "grounding",
    label: "Grounding",
    description: "Checks that an answer cites the excerpts that were retrieved.",
    placements: ["output"],
    fields: [
      { key: "mode", label: "Mode", kind: "select", options: ["citations", "llm"], default: "citations" },
      { key: "min_support", label: "Minimum support", kind: "number", min: 0, max: 1, step: 0.05, default: 0.7 },
      { key: "action", label: "Action", kind: "select", options: ["block", "warn"], default: "block" },
    ],
  },
  {
    name: "schema",
    label: "Schema",
    description: "The payload must validate against a JSON Schema.",
    placements: ["output", "tool_output", "tool_input"],
    fields: [{ key: "json_schema", label: "JSON Schema", kind: "json" }],
  },
  {
    name: "regex",
    label: "Regex",
    description: "Blocks text that matches a deny pattern or lacks every allow pattern.",
    placements: ["input", "output", "tool_input", "tool_output"],
    fields: [
      { key: "deny", label: "Deny patterns", kind: "list", placeholder: "(?i)password" },
      { key: "allow", label: "Allow patterns", kind: "list" },
      { key: "ignore_case", label: "Ignore case", kind: "switch", default: false },
    ],
  },
  {
    name: "max_length",
    label: "Max length",
    description: "Limits the payload's text by characters or estimated tokens.",
    placements: ["input", "output", "tool_output"],
    fields: [
      { key: "chars", label: "Characters", kind: "number", min: 1 },
      { key: "tokens", label: "Tokens", kind: "number", min: 1 },
      { key: "action", label: "Action", kind: "select", options: ["block", "truncate"], default: "block" },
    ],
  },
  {
    name: "secrets",
    label: "Secrets",
    description: "Detects keys, tokens and passwords in text.",
    placements: ["input", "output", "tool_input", "tool_output"],
    fields: [{ key: "action", label: "Action", kind: "select", options: ["block", "redact"], default: "block" }],
  },
  {
    name: "tool_allowlist",
    label: "Tool allowlist",
    description: "Blocks calls to tools outside a list of names or globs.",
    placements: ["tool_input"],
    fields: [{ key: "tools", label: "Allowed tools", kind: "list", placeholder: "lookup_*" }],
  },
  {
    name: "tool_args",
    label: "Tool arguments",
    description: "Per-argument constraints for one tool: maximum, enum, regex and more.",
    placements: ["tool_input"],
    fields: [
      { key: "tool", label: "Tool", kind: "text", placeholder: "issue_refund" },
      { key: "rules", label: "Rules", kind: "json", help: 'For example {"amount": {"maximum": 5000}}' },
    ],
  },
];

export const GUARDRAIL_NAMES: string[] = GUARDRAIL_CATALOG.map((g) => g.name);

export function guardrailInfo(name: string): GuardrailInfo | undefined {
  return GUARDRAIL_CATALOG.find((g) => g.name === name);
}

export const PLACEMENT_LABELS: Record<GuardrailPlacement, string> = {
  input: "Input",
  output: "Output",
  tool_input: "Tool input",
  tool_output: "Tool output",
};

export const PLACEMENT_HINTS: Record<GuardrailPlacement, string> = {
  input: "Checked on the run input before the first model call.",
  output: "Checked on the final output.",
  tool_input: "Checked on the arguments of each tool call, before approval.",
  tool_output: "Checked on each tool result before the model sees it.",
};

export const BUDGET_WINDOWS = ["minute", "hour", "day", "week", "month", "total"] as const;
export const RETRY_KINDS = ["Timeout", "ConnectionFailed", "Http5xx", "Http429"] as const;
