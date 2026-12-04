import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadDraft, saveDraft } from "@/lib/storage";
import { UNDO_LEVELS, useEditorDoc } from "./useEditorDoc";
import { addStep, setPath } from "./yamlOps";

const BASE = `# Refund helper
apiVersion: atliq.agentbuilder/v1
kind: Agent
metadata:
  id: refund-helper
  name: Refund helper
spec:
  model: default
  workflow:
    start: a
    steps:
      - {id: a, type: llm, prompt: hi, next: z}   # the first step
      - {id: z, type: end, output: {ok: true}}
`;

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("useEditorDoc", () => {
  it("applies operations, undoes and redoes them", () => {
    const { result } = renderHook(() => useEditorDoc("refund-helper", BASE, 1));
    expect(result.current.dirty).toBe(false);
    act(() => void result.current.apply((t) => addStep(t, "llm").text));
    expect(result.current.dirty).toBe(true);
    expect(result.current.model.nodes.map((n) => n.id)).toEqual(["a", "z", "llm_1"]);
    act(() => result.current.undo());
    expect(result.current.text).toBe(BASE);
    expect(result.current.canRedo).toBe(true);
    act(() => result.current.redo());
    expect(result.current.model.nodes).toHaveLength(3);
  });

  it("keeps thirty levels of undo and drops older ones", () => {
    const { result } = renderHook(() => useEditorDoc("refund-helper", BASE, 1));
    for (let i = 0; i < UNDO_LEVELS + 10; i++) act(() => void result.current.apply((t) => setPath(t, ["spec", "workflow", "steps", 0, "prompt"], `p${i}`)));
    let undone = 0;
    while (result.current.canUndo) {
      act(() => result.current.undo());
      undone += 1;
    }
    expect(undone).toBe(UNDO_LEVELS);
    // thirty steps back from p39 is p9: the first ten edits are out of reach
    expect(result.current.text).toContain("prompt: p9");
  });

  it("merges edits with the same key made in quick succession into one undo step", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { result } = renderHook(() => useEditorDoc("refund-helper", BASE, 1));
    for (const ch of ["h", "he", "hel", "hell", "hello"]) act(() => void result.current.apply((t) => setPath(t, ["spec", "workflow", "steps", 0, "prompt"], ch), { coalesce: "prompt" }));
    act(() => result.current.undo());
    expect(result.current.text).toBe(BASE);
    expect(result.current.canUndo).toBe(false);
  });

  it("keeps the last valid model while the YAML has a syntax error", () => {
    const { result } = renderHook(() => useEditorDoc("refund-helper", BASE, 1));
    act(() => result.current.setText(`${BASE}\n  broken: [`));
    expect(result.current.stale).toBe(true);
    expect(result.current.model.nodes.map((n) => n.id)).toEqual(["a", "z"]);
    expect(result.current.apply((t) => addStep(t, "llm").text)).toBe(false);
  });

  it("stores unsaved changes in browser storage and restores them in a new editor", () => {
    vi.useFakeTimers();
    const first = renderHook(() => useEditorDoc("refund-helper", BASE, 1));
    act(() => void first.result.current.apply((t) => addStep(t, "tool").text));
    act(() => void vi.advanceTimersByTime(500));
    const draft = loadDraft("refund-helper");
    expect(draft?.baseVersion).toBe(1);
    expect(draft?.text).toContain("tool_1");
    first.unmount();

    const second = renderHook(() => useEditorDoc("refund-helper", BASE, 1));
    expect(second.result.current.restored).toEqual({ baseVersion: 1 });
    expect(second.result.current.model.nodes.map((n) => n.id)).toContain("tool_1");
    act(() => second.result.current.discard());
    expect(second.result.current.text).toBe(BASE);
    act(() => void vi.advanceTimersByTime(500));
    expect(loadDraft("refund-helper")).toBeNull();
  });

  it("clears the draft once the document is saved and treats it as the new baseline", () => {
    vi.useFakeTimers();
    saveDraft("refund-helper", { text: BASE + "# changed\n", baseVersion: 1, savedAt: 0 });
    const { result } = renderHook(() => useEditorDoc("refund-helper", BASE, 1));
    expect(result.current.dirty).toBe(true);
    act(() => result.current.markSaved(result.current.text, 2));
    act(() => void vi.advanceTimersByTime(500));
    expect(result.current.dirty).toBe(false);
    expect(result.current.baseVersion).toBe(2);
    expect(loadDraft("refund-helper")).toBeNull();
  });
});
