import { createContext, useContext, type ReactNode } from "react";
import type { ModelInfo, Tool } from "../api/types";
import type { EditorDoc, EditOptions } from "./useEditorDoc";
import type { SpecIssue } from "../spec/types";
import type { SuggestContext } from "./suggest";

export interface EditorContextValue {
  agentId: string;
  doc: EditorDoc;
  /** The current document as data (the last good one while the YAML has a syntax error). */
  json: unknown;
  selectedId: string | null;
  select: (id: string | null) => void;
  tools: Tool[];
  models: ModelInfo[];
  issues: SpecIssue[];
  /** Applies a text operation; shows a toast when the YAML cannot be edited. */
  edit: (op: (text: string) => string, options?: EditOptions) => boolean;
  /** Suggestion context for a template field of a step (or of the agent when `stepId` is null). */
  suggestContext: (stepId: string | null, extra?: SuggestContext["extra"]) => SuggestContext;
  readOnly: boolean;
}

const Ctx = createContext<EditorContextValue | null>(null);

export function EditorProvider({ value, children }: { value: EditorContextValue; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useEditor(): EditorContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useEditor must be used inside EditorProvider");
  return v;
}
