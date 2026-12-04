import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { Badge, Banner, Button, EmptyState, Icon, Segmented, Skeleton, Tab, TabList, TabPanel, Tabs, useToast, type CommandItem, type StatusKey } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage, isApiError } from "@/api/errors";
import { qk, useAgent, useModels, useTools } from "@/api/queries";
import { type ShortcutHelp, useRegisterCommands } from "@/app/commands";
import { ErrorState, Mono, useDocumentTitle } from "@/components/common";
import { EditorProvider, type EditorContextValue } from "@/editor/context";
import { autoLayout, resolvePositions, spotAfter } from "@/editor/model";
import { readableSteps, type SuggestContext } from "@/editor/suggest";
import { Canvas, type CanvasHandle } from "@/editor/ui/Canvas";
import { ExportDialog, HistoryDrawer, SaveDialog } from "@/editor/ui/EditorDialogs";
import { AgentSettings, ApprovalsPanel, BudgetPanel, GuardrailsPanel } from "@/editor/ui/AgentPanels";
import { Palette, ProblemsDock, YamlTab, type ProblemRow, type YamlTabHandle } from "@/editor/ui/EditorParts";
import { RunTestPanel } from "@/editor/ui/RunTestPanel";
import { StepForm } from "@/editor/ui/StepForm";
import { useEditorDoc } from "@/editor/useEditorDoc";
import { addStep, connect, disconnect, duplicateStep, removeStep, rangeOfIssue, setPositions, toYamlText } from "@/editor/yamlOps";
import { clockTime } from "@/lib/format";
import { useUrlParams } from "@/lib/useUrlState";
import { asRecord, STEP_LABELS, STEP_TYPES, type Position, type SpecIssue, type Step, type StepType } from "@/spec/types";
import { normalizeIssuePath as normalizePath, stepIdOfPath, validateSpec } from "@/spec/validate";
import type { GraphEdge } from "@/spec/graph";
import type { Agent } from "@/api/types";

type SideTab = "properties" | "guardrails" | "budget" | "approvals" | "run";
const SIDE_TABS: SideTab[] = ["properties", "guardrails", "budget", "approvals", "run"];

export default function EditorPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const agent = useAgent(id);
  useDocumentTitle(agent.data ? `${agent.data.name} · Editor` : "Editor");

  useEffect(() => {
    if (agent.data && agent.data.source === "project") navigate(`/projects/${encodeURIComponent(agent.data.project_id ?? agent.data.id)}`, { replace: true });
  }, [agent.data, navigate]);

  if (agent.isError) {
    const missing = isApiError(agent.error) && agent.error.status === 404;
    return (
      <div className="au-container au-page">
        {missing ? (
          <EmptyState
            eyebrow="404 — Agent"
            title="That agent does not exist"
            description={`There is no agent with the id ${id ?? ""}. It may have been deleted.`}
            actions={<Link to="/agents"><Button tabIndex={-1}>Back to agents</Button></Link>}
          />
        ) : (
          <ErrorState error={agent.error} onRetry={() => void agent.refetch()} title="The agent could not be loaded" />
        )}
      </div>
    );
  }
  if (!agent.data || agent.data.source === "project") {
    return (
      <div className="cx-editor cx-editor--loading" aria-busy="true">
        <div className="cx-editor__bar">
          <Skeleton variant="text" width={240} />
        </div>
        <div className="cx-editor__skeleton">
          <Skeleton variant="block" height={420} />
        </div>
      </div>
    );
  }
  return <EditorInner key={agent.data.id} agent={agent.data} />;
}

function EditorInner({ agent }: { agent: Agent }) {
  const agentId = agent.id;
  const client = useQueryClient();
  const { toast } = useToast();
  const tools = useTools();
  const models = useModels();
  const [params, setParams] = useUrlParams({ tab: "canvas", step: "", panel: "properties" });
  const canvas = useRef<CanvasHandle>(null);
  const yaml = useRef<YamlTabHandle>(null);

  const serverText = useMemo(() => toYamlText(agent.definition ?? {}), [agent.definition]);
  const doc = useEditorDoc(agentId, serverText, agent.live_version);

  const lastJson = useRef<unknown>(null);
  if (doc.parsed.ok) lastJson.current = doc.parsed.json;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const json = useMemo(() => lastJson.current ?? agent.definition ?? {}, [doc.parsed, agent.definition]);
  const spec = asRecord(asRecord(json)?.spec) ?? {};

  const tab = params.tab === "yaml" ? "yaml" : "canvas";
  const side = (SIDE_TABS as string[]).includes(params.panel) ? (params.panel as SideTab) : "properties";
  const [pane, setPane] = useState<"palette" | "canvas" | "side">("canvas");
  const [runMounted, setRunMounted] = useState(side === "run");
  useEffect(() => {
    if (side === "run") setRunMounted(true);
  }, [side]);

  const selectedId = params.step && doc.model.nodes.some((n) => n.id === params.step) ? params.step : null;
  const select = useCallback(
    (stepId: string | null) => {
      setParams({ step: stepId, ...(stepId ? { panel: "properties" } : {}) });
      if (stepId && window.matchMedia("(max-width: 900px)").matches) setPane("side");
    },
    [setParams],
  );
  const setTab = (next: string) => setParams({ tab: next });
  const setSide = (next: string) => setParams({ panel: next });

  // ---- validation: live checks in the browser, the service on demand
  const knownTools = useMemo(() => (tools.data ? tools.data.map((t) => t.name) : undefined), [tools.data]);
  const localIssues = useMemo(() => validateSpec(json, { knownTools }), [json, knownTools]);
  const [service, setService] = useState<{ text: string; issues: SpecIssue[]; at: string } | null>(null);
  const issues = useMemo(() => {
    const serviceIssues = service && service.text === doc.text ? service.issues : [];
    const seen = new Set<string>();
    const out: SpecIssue[] = [];
    for (const i of [...localIssues, ...serviceIssues]) {
      const key = `${i.severity}|${normalizePath(i.path)}|${i.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...i, path: normalizePath(i.path) });
    }
    return out;
  }, [localIssues, service, doc.text]);
  const errors = issues.filter((i) => i.severity === "error").length + (doc.parsed.ok ? 0 : 1);

  const problemsByStep = useMemo(() => {
    const out: Record<string, { errors: number; warnings: number }> = {};
    for (const i of issues) {
      const sid = stepIdOfPath(i.path, json);
      if (!sid) continue;
      const row = (out[sid] ??= { errors: 0, warnings: 0 });
      if (i.severity === "error") row.errors += 1;
      else row.warnings += 1;
    }
    return out;
  }, [issues, json]);

  const rows = useMemo<ProblemRow[]>(() => {
    const list: ProblemRow[] = [];
    if (!doc.parsed.ok) {
      for (const p of doc.parsed.problems) list.push({ issue: { path: `line ${p.line}`, message: p.message, severity: "error", source: "yaml" }, stepId: null });
    }
    for (const i of issues) list.push({ issue: i, stepId: stepIdOfPath(i.path, json) });
    list.sort((a, b) => (a.issue.severity === b.issue.severity ? 0 : a.issue.severity === "error" ? -1 : 1));
    return list;
  }, [issues, json, doc.parsed]);

  const [problemsOpen, setProblemsOpen] = useState(false);
  const validate = useMutation({
    mutationFn: async () => {
      if (!doc.parsed.ok) throw new Error("The YAML has a syntax error. Fix it first.");
      return api.agents.validate(doc.parsed.json as Record<string, unknown>);
    },
    onSuccess: (result) => {
      const out: SpecIssue[] = [
        ...(result.errors ?? []).map((e) => ({ path: e.path, message: e.message, code: e.code ?? undefined, severity: "error" as const, source: "service" as const })),
        ...(result.warnings ?? []).map((e) => ({ path: e.path, message: e.message, code: e.code ?? undefined, severity: "warning" as const, source: "service" as const })),
      ];
      setService({ text: doc.text, issues: out, at: clockTime(Date.now()) });
      const total = out.length + localIssues.length;
      if (total > 0) setProblemsOpen(true);
      toast({
        title: result.valid && localIssues.every((i) => i.severity !== "error") ? "Valid" : "Problems found",
        message: result.valid && total === 0 ? "The service accepts this document." : `${out.length} reported by the service. See Problems.`,
        duration: 3000,
      });
    },
    onError: (e) => toast({ kind: "error", title: "Could not validate", message: errorMessage(e) }),
  });

  // ---- editing
  const edit = useCallback<EditorContextValue["edit"]>(
    (op, options) => {
      if (!doc.parsed.ok) {
        toast({ kind: "error", title: "The YAML has a syntax error", message: "Fix it in the YAML tab, then edit on the canvas again.", duration: 4000 });
        return false;
      }
      return doc.apply(op, options);
    },
    [doc, toast],
  );

  const suggestContext = useCallback(
    (stepId: string | null, extra?: SuggestContext["extra"]): SuggestContext => ({
      inputSchema: asRecord(spec.input_schema),
      steps: readableSteps(json, stepId, doc.model.edges, doc.model.start),
      extra,
    }),
    [spec.input_schema, json, doc.model.edges, doc.model.start],
  );

  const ctx = useMemo<EditorContextValue>(
    () => ({ agentId, doc, json, selectedId, select, tools: tools.data ?? [], models: models.data ?? [], issues, edit, suggestContext, readOnly: false }),
    [agentId, doc, json, selectedId, select, tools.data, models.data, issues, edit, suggestContext],
  );

  const positions = useMemo(() => resolvePositions(doc.model), [doc.model]);
  const [fitKey, setFitKey] = useState(0);
  const [reveal, setReveal] = useState<{ id: string; n: number }>({ id: "", n: 0 });
  const emptyGraph = doc.model.nodes.length === 0;
  useEffect(() => setFitKey((k) => k + 1), [emptyGraph]);

  const withUndoToast = (message: string) => toast({ message, undo: () => doc.undo(), duration: 5000 });

  const addOfType = useCallback(
    (type: StepType, at?: Position) => {
      let newId = "";
      const parent = selectedId ? doc.model.nodes.find((n) => n.id === selectedId) : undefined;
      const position = at ?? spotAfter(positions, selectedId, doc.model.nodes);
      const ok = edit((t) => {
        const r = addStep(t, type, { defaults: type === "tool" ? { tool: tools.data?.[0]?.name } : undefined });
        newId = r.id;
        // pin where every step is now, so adding one does not shuffle the others
        let text = setPositions(r.text, newId ? { ...positions, [newId]: position } : positions);
        // a new step picks up the first free output of the selected one
        if (parent && !at && newId) {
          const step = parent.step;
          const explicit = (handle: string) => {
            const rec = asRecord(step);
            if (handle === "next") return !!rec?.next;
            if (handle === "on_reject") return !!rec?.on_reject;
            if (handle === "default") return !!rec?.default;
            return false;
          };
          const free = step.type === "branch" ? (explicit("default") ? null : "default") : step.type === "end" ? null : explicit("next") ? (step.type === "approval" && !explicit("on_reject") ? "on_reject" : null) : "next";
          if (free) text = connect(text, parent.id, free, newId);
        }
        return text;
      });
      if (ok && newId) {
        select(newId);
        setReveal((r) => ({ id: newId, n: r.n + 1 }));
      }
    },
    [edit, selectedId, doc.model.nodes, positions, tools.data, select],
  );

  const onConnect = useCallback((source: string, handle: string, target: string) => void edit((t) => connect(t, source, handle, target)), [edit]);
  const onDeleteEdge = useCallback((e: GraphEdge) => void edit((t) => disconnect(t, e.source, e.handle)), [edit]);
  const onDeleteNode = useCallback(
    (stepId: string) => {
      const { [stepId]: _gone, ...kept } = positions;
      void _gone;
      if (edit((t) => setPositions(removeStep(t, stepId), kept))) {
        select(null);
        withUndoToast(`Deleted ${stepId}.`);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [edit, select, positions],
  );
  const onDuplicateNode = useCallback(
    (stepId: string) => {
      let newId = "";
      if (
        edit((t) => {
          const r = duplicateStep(t, stepId);
          newId = r.id;
          const p = positions[stepId];
          return p && r.id ? setPositions(r.text, { [r.id]: { x: p.x + 40, y: p.y + 60 } }) : r.text;
        })
      ) {
        if (newId) select(newId);
      }
    },
    [edit, positions, select],
  );
  const onMoved = useCallback((moved: Record<string, Position>) => void edit((t) => setPositions(t, moved)), [edit]);
  const onAutoLayout = useCallback(() => {
    edit((t) => setPositions(t, autoLayout(doc.model)));
    setFitKey((k) => k + 1);
  }, [edit, doc.model]);

  // ---- save, history, export
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const afterSave = useRef<(() => void) | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);

  const save = useMutation({
    mutationFn: async (note: string) => {
      if (!doc.parsed.ok) throw new Error("The YAML has a syntax error.");
      return api.agents.update(agentId, doc.parsed.json as Record<string, unknown>, note || undefined);
    },
    onSuccess: (updated) => {
      doc.markSaved(doc.text, updated.live_version);
      client.setQueryData(qk.agent(agentId), updated);
      void client.invalidateQueries({ queryKey: qk.agents });
      void client.invalidateQueries({ queryKey: qk.agentVersions(agentId) });
      setSaveOpen(false);
      setSaveError(null);
      setService(null);
      toast({ title: "Published", message: `${updated.name} is live as version ${updated.live_version}.`, duration: 4000 });
      const then = afterSave.current;
      afterSave.current = null;
      then?.();
    },
    onError: (e) => {
      if (isApiError(e) && e.status === 422 && e.details.length) {
        setService({
          text: doc.text,
          at: clockTime(Date.now()),
          issues: e.details.map((d) => ({ path: d.path, message: d.message, severity: "error" as const, source: "service" as const })),
        });
        setProblemsOpen(true);
      }
      setSaveError(errorMessage(e));
    },
  });

  const requestSave = useCallback(() => {
    setSaveError(null);
    setSaveOpen(true);
  }, []);

  // ---- keyboard
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      const target = event.target as HTMLElement | null;
      const typing = !!target?.closest("input, textarea, select, [contenteditable='true'], .cm-editor");
      if (key === "s") {
        event.preventDefault();
        requestSave();
      } else if (!typing && key === "z") {
        event.preventDefault();
        if (event.shiftKey) doc.redo();
        else doc.undo();
      } else if (!typing && key === "y") {
        event.preventDefault();
        doc.redo();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [doc, requestSave]);

  const openRun = useCallback(() => {
    setRunMounted(true);
    setParams({ panel: "run" });
    if (window.matchMedia("(max-width: 900px)").matches) setPane("side");
  }, [setParams]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true'], .cm-editor, [role='dialog'], [role='alertdialog']")) return;
      if (document.querySelector("[role='dialog'][aria-modal='true']")) return;
      const key = event.key;
      if (key === "v") validate.mutate();
      else if (key === "r") openRun();
      else if (key === "h") setHistoryOpen(true);
      else if (key === "e") setExportOpen(true);
      else if (key === "t") setParams({ tab: tab === "canvas" ? "yaml" : "canvas" });
      else if (key === "p") setProblemsOpen((o) => !o);
      else return;
      event.preventDefault();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [validate, openRun, setParams, tab]);

  const commandItems = useMemo<CommandItem[]>(
    () => [
      { id: "ed:save", title: "Save and publish", hint: "Makes the version live immediately", group: "Editor", shortcut: ["Ctrl", "S"], onSelect: requestSave },
      { id: "ed:validate", title: "Validate", hint: "Check the document with the service", group: "Editor", shortcut: "V", onSelect: () => validate.mutate() },
      { id: "ed:run", title: "Run test", hint: "Open the test panel", group: "Editor", shortcut: "R", onSelect: openRun },
      { id: "ed:history", title: "History", hint: "Versions and restore", group: "Editor", shortcut: "H", onSelect: () => setHistoryOpen(true) },
      { id: "ed:export", title: "Export project", hint: "Download the agent as a code project", group: "Editor", shortcut: "E", onSelect: () => setExportOpen(true) },
      { id: "ed:tab", title: tab === "canvas" ? "Show the YAML tab" : "Show the canvas tab", group: "Editor", shortcut: "T", onSelect: () => setParams({ tab: tab === "canvas" ? "yaml" : "canvas" }) },
      { id: "ed:layout", title: "Auto-layout the canvas", group: "Editor", onSelect: onAutoLayout },
      { id: "ed:undo", title: "Undo", group: "Editor", shortcut: ["Ctrl", "Z"], onSelect: () => doc.undo() },
      { id: "ed:redo", title: "Redo", group: "Editor", shortcut: ["Ctrl", "Shift", "Z"], onSelect: () => doc.redo() },
      ...STEP_TYPES.map((type) => ({ id: `ed:add:${type}`, title: `Add ${STEP_LABELS[type]} step`, group: "Editor", keywords: ["step", "node", type], onSelect: () => addOfType(type) }) satisfies CommandItem),
    ],
    [requestSave, validate, openRun, tab, setParams, onAutoLayout, doc, addOfType],
  );
  const shortcutHelp = useMemo<ShortcutHelp[]>(
    () => [
      { keys: ["Ctrl", "S"], label: "Save and publish", group: "Editor" },
      { keys: ["Ctrl", "Z"], label: "Undo (30 levels)", group: "Editor" },
      { keys: ["Ctrl", "Shift", "Z"], label: "Redo", group: "Editor" },
      { keys: ["V"], label: "Validate", group: "Editor" },
      { keys: ["R"], label: "Open the Run test panel", group: "Editor" },
      { keys: ["H"], label: "History", group: "Editor" },
      { keys: ["E"], label: "Export", group: "Editor" },
      { keys: ["T"], label: "Switch between Canvas and YAML", group: "Editor" },
      { keys: ["P"], label: "Show or hide Problems", group: "Editor" },
      { keys: ["Del"], label: "Delete the selected step or edge (canvas focused)", group: "Canvas" },
      { keys: ["Ctrl", "D"], label: "Duplicate the selected step (canvas focused)", group: "Canvas" },
      { keys: ["Esc"], label: "Clear the selection", group: "Canvas" },
    ],
    [],
  );
  useRegisterCommands("editor", commandItems, shortcutHelp);

  // ---- run test state shown on the canvas
  const [runStatuses, setRunStatuses] = useState<Record<string, StatusKey>>({});
  const [executingId, setExecutingId] = useState<string | null>(null);
  const onRunState = useCallback((statuses: Record<string, StatusKey>, executing: string | null) => {
    setRunStatuses((prev) => (JSON.stringify(prev) === JSON.stringify(statuses) ? prev : statuses));
    setExecutingId(executing);
  }, []);

  const onSelectProblem = (row: ProblemRow) => {
    if (row.issue.source === "yaml") {
      setTab("yaml");
      const line = Number(/line (\d+)/.exec(row.issue.path)?.[1] ?? 1);
      const p = doc.parsed.ok ? null : doc.parsed.problems.find((x) => x.line === line);
      if (p) setTimeout(() => yaml.current?.jumpToOffset(p.from), 60);
      return;
    }
    if (row.stepId) {
      select(row.stepId);
      canvas.current?.focusNode(row.stepId);
    }
    if (tab === "yaml" && doc.parsed.ok) {
      const range = rangeOfIssue(doc.parsed.doc, row.issue.path);
      if (range) yaml.current?.jumpToOffset(range[0]);
    }
  };

  const selectedStep: Step | null = selectedId ? (doc.model.nodes.find((n) => n.id === selectedId)?.step ?? null) : null;
  const dirty = doc.dirty;
  const liveVersion = agent.live_version;
  const lastValidated = service ? service.at : null;

  return (
    <EditorProvider value={ctx}>
      <div className="cx-editor" data-testid="editor" data-pane={pane}>
        <header className="cx-editor__bar">
          <div className="cx-editor__title">
            <Link to="/agents" className="cx-editor__back" aria-label="Back to agents">
              <Icon name="arrow-left" />
            </Link>
            <h1 className="cx-editor__name">{agent.name}</h1>
            <Mono className="cx-editor__id">{agentId}</Mono>
            <span className="cx-livechip" data-testid="version-chip" title={`Version ${liveVersion} is live`}>
              <span aria-hidden="true">● </span>v{liveVersion} <span className="cx-livechip__state">live</span>
            </span>
            {dirty ? (
              <Badge variant="outline" data-testid="dirty-badge">
                Unsaved changes
              </Badge>
            ) : null}
          </div>
          <div className="cx-editor__actions">
            <Button size="sm" variant="ghost" aria-label="Undo" disabled={!doc.canUndo} onClick={doc.undo} title="Undo (Ctrl Z)">
              <span aria-hidden="true">↶ </span>Undo
            </Button>
            <Button size="sm" variant="ghost" aria-label="Redo" disabled={!doc.canRedo} onClick={doc.redo} title="Redo (Ctrl Shift Z)">
              <span aria-hidden="true">↷ </span>Redo
            </Button>
            <Button size="sm" variant="secondary" onClick={() => validate.mutate()} loading={validate.isPending} title="Validate (V)">
              Validate
            </Button>
            <Button size="sm" variant="secondary" onClick={openRun} title="Run test (R)">
              Run test
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setHistoryOpen(true)} title="History (H)">
              History
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setExportOpen(true)} title="Export (E)">
              Export
            </Button>
            <Button size="sm" variant="primary" arrow onClick={requestSave} title="Save and publish (Ctrl S)">
              Save and publish
            </Button>
          </div>
        </header>
        <div className="cx-editor__notes">
          <p className="cx-editor__publishnote" role="note">
            <span aria-hidden="true">! </span>Saving publishes immediately. There is no review or staging step.
          </p>
          {doc.restored ? (
            <p className="cx-editor__restored" role="status">
              <span>
                Restored unsaved changes from your last visit{doc.restored.baseVersion !== liveVersion ? ` (started from v${doc.restored.baseVersion}; v${liveVersion} is live now)` : ""}.
              </span>
              <Button size="sm" variant="ghost" onClick={doc.discard}>
                Discard them
              </Button>
              <Button size="sm" variant="ghost" onClick={doc.dismissRestored}>
                Keep
              </Button>
            </p>
          ) : null}
        </div>

        <div className="cx-editor__switch">
          <Segmented
            aria-label="Editor section"
            size="sm"
            value={pane === "canvas" ? tab : pane}
            onValueChange={(v) => {
              // one switch on phones: Canvas and YAML are two views of the middle pane
              if (v === "canvas" || v === "yaml") {
                setPane("canvas");
                setTab(v);
              } else setPane(v as "palette" | "side");
            }}
            options={[
              { value: "palette", label: "Steps" },
              { value: "canvas", label: "Canvas" },
              { value: "yaml", label: "YAML" },
              { value: "side", label: "Properties" },
            ]}
          />
        </div>

        <div className="cx-editor__body">
          <aside className="cx-editor__palette" data-pane="palette">
            <Palette onAdd={(t) => addOfType(t)} />
          </aside>

          <section className="cx-editor__center" data-pane="canvas" aria-label="Workflow">
            <Tabs value={tab} onValueChange={setTab} className="cx-editor__tabs">
              <TabList>
                <Tab value="canvas">Canvas</Tab>
                <Tab value="yaml">YAML</Tab>
              </TabList>
              <TabPanel value="canvas" className="cx-editor__canvas">
                {doc.stale ? (
                  <Banner variant="note" title="The YAML has a syntax error" className="cx-editor__stale">
                    The canvas shows the last valid version. Fix the YAML to edit here again.
                  </Banner>
                ) : null}
                <Canvas
                  ref={canvas}
                  model={doc.model}
                  positions={positions}
                  selectedId={selectedId}
                  onSelect={select}
                  onMoved={onMoved}
                  onConnect={onConnect}
                  onDeleteNode={onDeleteNode}
                  onDeleteEdge={onDeleteEdge}
                  onDuplicateNode={onDuplicateNode}
                  onDropStep={(type, at) => addOfType(type, at)}
                  problems={problemsByStep}
                  statuses={runStatuses}
                  executingId={executingId}
                  readOnly={false}
                  onAutoLayout={onAutoLayout}
                  fitKey={fitKey}
                  reveal={reveal}
                />
              </TabPanel>
              <TabPanel value="yaml" className="cx-editor__yamlpanel">
                <YamlTab ref={yaml} text={doc.text} onChange={(t) => doc.setText(t, { coalesce: "yaml" })} parsed={doc.parsed} issues={issues} active={tab === "yaml"} />
              </TabPanel>
            </Tabs>
            <ProblemsDock rows={rows} open={problemsOpen} onToggle={() => setProblemsOpen((o) => !o)} validating={validate.isPending} onSelect={onSelectProblem} lastValidated={lastValidated} />
          </section>

          <aside className="cx-editor__side" data-pane="side" aria-label="Properties">
            <Tabs value={side} onValueChange={setSide} className="cx-side">
              <TabList>
                <Tab value="properties">Properties</Tab>
                <Tab value="guardrails">Guardrails</Tab>
                <Tab value="budget">Budget</Tab>
                <Tab value="approvals">Approvals</Tab>
                <Tab value="run">Run test</Tab>
              </TabList>
              <TabPanel value="properties" className="cx-side__panel">
                {selectedStep ? <StepForm key={selectedStep.id as string} step={selectedStep} /> : <AgentSettings />}
              </TabPanel>
              <TabPanel value="guardrails" className="cx-side__panel">
                <GuardrailsPanel />
              </TabPanel>
              <TabPanel value="budget" className="cx-side__panel">
                <BudgetPanel />
              </TabPanel>
              <TabPanel value="approvals" className="cx-side__panel">
                <ApprovalsPanel />
              </TabPanel>
              <TabPanel value="run" className="cx-side__panel">
                {runMounted ? (
                  <RunTestPanel
                    agentId={agentId}
                    liveVersion={liveVersion}
                    dirty={dirty}
                    inputSchema={spec.input_schema}
                    onRequestSave={(then) => {
                      afterSave.current = then;
                      requestSave();
                    }}
                    onState={onRunState}
                    selectedId={selectedId}
                    onSelectStep={(sid) => {
                      setParams({ step: sid });
                    }}
                  />
                ) : null}
              </TabPanel>
            </Tabs>
          </aside>
        </div>
      </div>

      <SaveDialog
        open={saveOpen}
        onClose={() => {
          setSaveOpen(false);
          afterSave.current = null;
        }}
        onConfirm={(note) => save.mutate(note)}
        saving={save.isPending}
        nextVersion={liveVersion + 1}
        errors={errors}
        reason={dirty ? undefined : "Nothing changed since the live version. Saving creates an identical version."}
        error={saveError}
      />
      <HistoryDrawer
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        agentId={agentId}
        dirty={dirty}
        onRestored={() => {
          setHistoryOpen(false);
          void api.agents.get(agentId).then((fresh) => {
            client.setQueryData(qk.agent(agentId), fresh);
            doc.markSaved(toYamlText(fresh.definition ?? {}), fresh.live_version);
            void client.invalidateQueries({ queryKey: qk.agents });
          });
        }}
      />
      <ExportDialog open={exportOpen} onClose={() => setExportOpen(false)} agentId={agentId} liveVersion={liveVersion} liveDocument={agent.definition} dirty={dirty} tools={tools.data ?? []} />
    </EditorProvider>
  );
}
