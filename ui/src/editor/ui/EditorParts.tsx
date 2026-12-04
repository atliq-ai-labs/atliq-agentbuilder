import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type DragEvent } from "react";
import { CodeEditor, Icon, type CodeEditorHandle, type CursorInfo, type EditorDiagnostic } from "@atliq/ui";
import { EditorView } from "@codemirror/view";
import { STEP_HINTS, STEP_LABELS, STEP_TYPES, type SpecIssue, type StepType } from "../../spec/types";
import { rangeOfIssue, rangeOfPath, parseIssuePath, type ParsedText } from "../yamlOps";
import { STEP_DRAG_TYPE } from "./Canvas";

// ------------------------------------------------------------------------------------------------ palette

export function Palette({ onAdd, disabled }: { onAdd: (type: StepType) => void; disabled?: boolean }) {
  const onDragStart = (e: DragEvent<HTMLButtonElement>, type: StepType) => {
    e.dataTransfer.setData(STEP_DRAG_TYPE, type);
    e.dataTransfer.setData("text/plain", type);
    e.dataTransfer.effectAllowed = "copy";
  };
  return (
    <nav className="cx-palette" aria-label="Step palette">
      <h2 className="cx-panelhead">Steps</h2>
      <ul className="cx-palette__list">
        {STEP_TYPES.map((type) => (
          <li key={type}>
            <button type="button" className="cx-palette__item" draggable={!disabled} disabled={disabled} onDragStart={(e) => onDragStart(e, type)} onClick={() => onAdd(type)} data-step-type={type} aria-label={`Add ${STEP_LABELS[type]} step`} title={`${STEP_HINTS[type]} Drag to the canvas or click to add.`}>
              <Icon name={`node-${type}` as "node-llm"} className="cx-palette__glyph" />
              <span className="cx-palette__text">
                <span className="cx-palette__label">{STEP_LABELS[type]}</span>
                <span className="cx-palette__hint">{STEP_HINTS[type]}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <p className="cx-palette__tip">Drag onto the canvas, or select a step and click to add the next one after it.</p>
    </nav>
  );
}

// ------------------------------------------------------------------------------------------------ YAML

export interface YamlTabHandle {
  jumpToStep: (index: number) => void;
  jumpToOffset: (offset: number) => void;
}

export const YamlTab = forwardRef<
  YamlTabHandle,
  {
    text: string;
    onChange: (text: string) => void;
    parsed: ParsedText;
    issues: SpecIssue[];
    readOnly?: boolean;
    active: boolean;
  }
>(function YamlTab({ text, onChange, parsed, issues, readOnly, active }, ref) {
  const editor = useRef<CodeEditorHandle>(null);
  const [cursor, setCursor] = useState<CursorInfo>({ line: 1, column: 1, offset: 0 });

  const diagnostics = useMemo<EditorDiagnostic[]>(() => {
    const out: EditorDiagnostic[] = [];
    for (const p of parsed.problems) out.push({ from: Math.min(p.from, text.length), to: Math.min(Math.max(p.to, p.from + 1), text.length), severity: "error", message: p.message });
    if (parsed.ok) {
      for (const issue of issues) {
        const range = rangeOfIssue(parsed.doc, issue.path);
        if (!range) continue;
        out.push({ from: range[0], to: Math.max(range[1], range[0] + 1), severity: issue.severity === "error" ? "error" : "warning", message: issue.message });
      }
    }
    return out;
  }, [parsed, issues, text.length]);

  useImperativeHandle(
    ref,
    () => ({
      jumpToStep: (index: number) => {
        const view = editor.current?.getView();
        if (!view || !parsed.ok) return;
        const range = rangeOfPath(parsed.doc, ["spec", "workflow", "steps", index]);
        if (!range) return;
        const from = Math.min(range[0], view.state.doc.length);
        view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: "start", yMargin: 24 }) });
      },
      jumpToOffset: (offset: number) => {
        const view = editor.current?.getView();
        if (!view) return;
        const from = Math.min(offset, view.state.doc.length);
        view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
        view.focus();
      },
    }),
    [parsed],
  );

  useEffect(() => {
    if (active) editor.current?.getView()?.requestMeasure();
  }, [active]);

  const errors = diagnostics.filter((d) => d.severity === "error").length;
  return (
    <div className="cx-yaml" hidden={!active}>
      <CodeEditor
        ref={editor}
        value={text}
        language="yaml"
        onChange={onChange}
        diagnostics={diagnostics}
        onCursor={setCursor}
        readOnly={readOnly}
        ariaLabel="Agent document (YAML)"
        height="100%"
        className="cx-yaml__editor"
        status={parsed.ok ? (errors ? `${errors} problem${errors === 1 ? "" : "s"}` : "Valid YAML") : "Syntax error"}
        title="agent.yaml"
      />
      <div className="cx-yaml__bar" role="status" aria-live="polite">
        <span className="cx-mono">Ln {cursor.line}, Col {cursor.column}</span>
        <span>{parsed.ok ? "Edits update the canvas as you type" : `Syntax error on line ${parsed.problems[0]?.line ?? 1}: ${parsed.problems[0]?.message ?? ""}. The canvas shows the last valid version.`}</span>
      </div>
    </div>
  );
});

// ------------------------------------------------------------------------------------------------ problems

export interface ProblemRow {
  issue: SpecIssue;
  stepId: string | null;
}

export function ProblemsDock({
  rows,
  open,
  onToggle,
  validating,
  onSelect,
  lastValidated,
}: {
  rows: ProblemRow[];
  open: boolean;
  onToggle: () => void;
  validating: boolean;
  onSelect: (row: ProblemRow) => void;
  lastValidated: string | null;
}) {
  const errors = rows.filter((r) => r.issue.severity === "error").length;
  const warnings = rows.length - errors;
  const summary = validating ? "Checking…" : errors === 0 && warnings === 0 ? "No problems" : `${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}`;
  return (
    <section className={open ? "cx-problems is-open" : "cx-problems"} aria-label="Problems">
      <button type="button" className="cx-problems__bar" aria-expanded={open} aria-controls="problems-list" onClick={onToggle}>
        <span className="cx-problems__title">Problems</span>
        <span className={errors ? "cx-problems__count is-error" : "cx-problems__count"}>{rows.length}</span>
        <span className="cx-problems__summary" aria-live="polite">
          {errors > 0 ? "✕ " : warnings > 0 ? "! " : "✓ "}
          {summary}
        </span>
        {lastValidated ? <span className="cx-problems__time au-muted">checked {lastValidated}</span> : null}
        <Icon name={open ? "chevron-down" : "chevron-up"} className="cx-problems__chev" />
      </button>
      {open ? (
        <div id="problems-list" className="cx-problems__list">
          {rows.length === 0 ? (
            <p className="cx-help cx-problems__empty">Nothing to fix. Validate checks the document with the service as well.</p>
          ) : (
            <ul aria-label="Problem list">
              {rows.map((row, i) => (
                <li key={`${row.issue.path}:${row.issue.message}:${i}`}>
                  <button type="button" className="cx-problem" onClick={() => onSelect(row)}>
                    <span className={row.issue.severity === "error" ? "cx-problem__sev is-error" : "cx-problem__sev"} aria-label={row.issue.severity}>
                      {row.issue.severity === "error" ? "✕" : "!"}
                    </span>
                    <span className="cx-problem__msg">{row.issue.message}</span>
                    {row.stepId ? <span className="cx-problem__node cx-mono">{row.stepId}</span> : null}
                    <span className="cx-problem__path cx-mono">{row.issue.path}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}

export { parseIssuePath };
