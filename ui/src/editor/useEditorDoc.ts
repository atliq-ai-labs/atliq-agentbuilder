import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clearDraft, loadDraft, saveDraft } from "../lib/storage";
import { buildModel, type GraphModel } from "./model";
import { parseText, type ParsedText } from "./yamlOps";

export const UNDO_LEVELS = 30;

interface State {
  text: string;
  past: string[];
  future: string[];
  /** Edits with the same key within the window merge into one undo step (typing in a field). */
  key: string | null;
  at: number;
}

export interface EditOptions {
  coalesce?: string;
}

export interface EditorDoc {
  text: string;
  parsed: ParsedText;
  /** The last model that parsed, so the canvas keeps showing something while the YAML has a syntax error. */
  model: GraphModel;
  /** True when the current text does not parse and `model` is the last good one. */
  stale: boolean;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** Applies an operation `(text) => text`. Returns false when it changed nothing (or the text is broken). */
  apply: (op: (text: string) => string, options?: EditOptions) => boolean;
  setText: (text: string, options?: EditOptions) => void;
  undo: () => void;
  redo: () => void;
  /** Declares `text` as the saved baseline (after Save and publish). */
  markSaved: (text: string, version: number) => void;
  discard: () => void;
  /** A draft restored from browser storage at load, if any. */
  restored: { baseVersion: number } | null;
  dismissRestored: () => void;
  baseline: string;
  baseVersion: number;
}

const COALESCE_MS = 1200;

/**
 * The editor's document state: the YAML text, 30 levels of undo and redo, the parsed model, and a per-agent
 * draft kept in browser storage so unsaved changes survive a reload.
 */
export function useEditorDoc(agentId: string, serverText: string, serverVersion: number): EditorDoc {
  const initial = useMemo(() => {
    const draft = loadDraft(agentId);
    if (draft && draft.text !== serverText) return { text: draft.text, restored: { baseVersion: draft.baseVersion } };
    return { text: serverText, restored: null };
    // the draft is read once per mounted editor
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [state, setState] = useState<State>({ text: initial.text, past: [], future: [], key: null, at: 0 });
  const [baseline, setBaseline] = useState({ text: serverText, version: serverVersion });
  const [restored, setRestored] = useState(initial.restored);
  const lastGood = useRef<{ json: unknown; model: GraphModel } | null>(null);

  const parsed = useMemo(() => parseText(state.text), [state.text]);
  const model = useMemo(() => {
    if (parsed.ok) {
      const m = buildModel(parsed.json);
      lastGood.current = { json: parsed.json, model: m };
      return m;
    }
    return lastGood.current?.model ?? buildModel(null);
  }, [parsed]);

  const push = useCallback((prev: State, next: string, key: string | null): State => {
    if (next === prev.text) return prev;
    const now = Date.now();
    if (key && prev.key === key && now - prev.at < COALESCE_MS && prev.past.length) {
      return { ...prev, text: next, future: [], at: now };
    }
    return { text: next, past: [...prev.past, prev.text].slice(-UNDO_LEVELS), future: [], key, at: now };
  }, []);

  const textRef = useRef(state.text);
  textRef.current = state.text;

  const apply = useCallback(
    (op: (text: string) => string, options?: EditOptions) => {
      const next = op(textRef.current);
      if (next === textRef.current) return false;
      setState((prev) => push(prev, op(prev.text), options?.coalesce ?? null));
      return true;
    },
    [push],
  );
  const setText = useCallback((text: string, options?: EditOptions) => setState((prev) => push(prev, text, options?.coalesce ?? null)), [push]);
  const undo = useCallback(() => setState((prev) => (prev.past.length ? { text: prev.past[prev.past.length - 1] as string, past: prev.past.slice(0, -1), future: [prev.text, ...prev.future].slice(0, UNDO_LEVELS), key: null, at: 0 } : prev)), []);
  const redo = useCallback(() => setState((prev) => (prev.future.length ? { text: prev.future[0] as string, past: [...prev.past, prev.text].slice(-UNDO_LEVELS), future: prev.future.slice(1), key: null, at: 0 } : prev)), []);
  const markSaved = useCallback((text: string, version: number) => {
    setBaseline({ text, version });
    setRestored(null);
    clearDraft(agentId);
    setState((prev) => ({ ...prev, text, key: null }));
  }, [agentId]);
  const discard = useCallback(() => {
    setState((prev) => push({ ...prev, key: null }, baseline.text, null));
    setRestored(null);
    clearDraft(agentId);
  }, [push, baseline.text, agentId]);

  const dirty = state.text !== baseline.text;

  // keep the draft in browser storage (debounced), and drop it once the document matches the saved one
  useEffect(() => {
    const t = setTimeout(() => {
      if (dirty) saveDraft(agentId, { text: state.text, baseVersion: baseline.version, savedAt: Date.now() });
      else clearDraft(agentId);
    }, 350);
    return () => clearTimeout(t);
  }, [agentId, dirty, state.text, baseline.version]);

  return {
    text: state.text,
    parsed,
    model,
    stale: !parsed.ok,
    dirty,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    apply,
    setText,
    undo,
    redo,
    markSaved,
    discard,
    restored,
    dismissRestored: () => setRestored(null),
    baseline: baseline.text,
    baseVersion: baseline.version,
  };
}
