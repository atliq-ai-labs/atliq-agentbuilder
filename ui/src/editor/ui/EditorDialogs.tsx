import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Banner, Button, Checkbox, CodeBlock, ConfirmDialog, Dialog, Drawer, FileTree, FormField, Input, useToast } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage } from "@/api/errors";
import { qk, useAgentVersions } from "@/api/queries";
import type { AgentVersion, Tool } from "@/api/types";
import { Mono, TimeAgo } from "@/components/common";
import { exportFiles, treeOfPaths } from "@/spec/exportFiles";
import { asRecord } from "@/spec/types";
import { toYamlText } from "../yamlOps";

// ------------------------------------------------------------------------------------------------ save

export function SaveDialog({
  open,
  onClose,
  onConfirm,
  saving,
  nextVersion,
  errors,
  reason,
  error,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: (note: string) => void;
  saving: boolean;
  nextVersion: number;
  errors: number;
  reason?: string;
  error?: string | null;
}) {
  const [note, setNote] = useState("");
  return (
    <Dialog
      open={open}
      onClose={onClose}
      eyebrow="Publish"
      title="Save and publish"
      description={`Saving creates version ${nextVersion} and makes it live immediately. There is no review or staging step.`}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={() => onConfirm(note.trim())} loading={saving} disabled={errors > 0}>
            Save and publish
          </Button>
        </>
      }
    >
      <form
        className="cx-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!errors) onConfirm(note.trim());
        }}
      >
        {reason ? <Banner variant="note">{reason}</Banner> : null}
        {errors > 0 ? <Banner variant="alert" title="Fix the errors first">The document has {errors} error{errors === 1 ? "" : "s"}. The service refuses to save an invalid document.</Banner> : null}
        {error ? <Banner variant="alert" title="Not saved">{error}</Banner> : null}
        <FormField label="Note" help="Shown in the version history. Optional.">
          <Input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="What changed and why" autoComplete="off" />
        </FormField>
      </form>
    </Dialog>
  );
}

// ------------------------------------------------------------------------------------------------ history

function VersionRow({ v, current, onRestore }: { v: AgentVersion; current: boolean; onRestore: (v: AgentVersion) => void }) {
  const [view, setView] = useState(false);
  return (
    <li className="cx-version">
      <div className="cx-version__head">
        <Mono className="cx-version__num">v{v.version}</Mono>
        {v.live ? <span className="cx-livechip">Live</span> : null}
        <span className="cx-grow" />
        <TimeAgo value={v.created_at} className="au-muted" />
      </div>
      <p className="cx-version__note">{v.note || <span className="au-muted">No note</span>}</p>
      <p className="au-muted cx-version__by">by {v.created_by ?? "unknown"}</p>
      <div className="cx-row">
        <Button size="sm" variant="ghost" onClick={() => setView((x) => !x)} aria-expanded={view}>
          {view ? "Hide YAML" : "View YAML"}
        </Button>
        <Button size="sm" variant="secondary" disabled={current} onClick={() => onRestore(v)} title={current ? "This is the live version" : `Create a new version equal to v${v.version}`}>
          Restore
        </Button>
      </div>
      {view ? <CodeBlock code={toYamlText(v.definition)} language="yaml" maxHeight={260} /> : null}
    </li>
  );
}

export function HistoryDrawer({
  open,
  onClose,
  agentId,
  dirty,
  onRestored,
}: {
  open: boolean;
  onClose: () => void;
  agentId: string;
  dirty: boolean;
  onRestored: (version: number) => void;
}) {
  const versions = useAgentVersions(agentId, open);
  const { toast } = useToast();
  const [restoring, setRestoring] = useState<AgentVersion | null>(null);
  const restore = useMutation({
    mutationFn: (v: AgentVersion) => api.agents.rollback(agentId, v.version),
    onSuccess: (agent, v) => {
      toast({ title: "Version restored", message: `v${v.version} is live again as version ${agent.live_version}.` });
      setRestoring(null);
      onRestored(agent.live_version);
    },
    onError: (e) => {
      toast({ kind: "error", title: "Could not restore", message: errorMessage(e) });
      setRestoring(null);
    },
  });
  const live = versions.data?.data.find((v) => v.live)?.version ?? 0;
  return (
    <>
      <Drawer open={open} onClose={onClose} title="History" eyebrow="Versions" size="md">
        {versions.isPending ? <p className="cx-help">Loading versions…</p> : null}
        {versions.isError ? <Banner variant="alert">{errorMessage(versions.error)}</Banner> : null}
        <ol className="cx-versions" aria-label="Versions">
          {(versions.data?.data ?? []).map((v) => (
            <VersionRow key={v.version} v={v} current={v.version === live} onRestore={setRestoring} />
          ))}
        </ol>
      </Drawer>
      <ConfirmDialog
        open={!!restoring}
        onClose={() => setRestoring(null)}
        onConfirm={() => restoring && restore.mutate(restoring)}
        title={`Restore v${restoring?.version ?? ""}?`}
        description={`This creates a new version equal to v${restoring?.version ?? ""} and makes it live immediately.${dirty ? " Your unsaved changes in the editor are discarded." : ""}`}
        confirmLabel={`Restore v${restoring?.version ?? ""}`}
        destructive={false}
        loading={restore.isPending}
      />
    </>
  );
}

// ------------------------------------------------------------------------------------------------ export

function languageOf(path: string): string {
  if (path.endsWith(".yaml") || path.endsWith(".yml")) return "yaml";
  if (path.endsWith(".json") || path.endsWith(".jsonl")) return "json";
  if (path.endsWith(".toml")) return "toml";
  if (path.endsWith(".py")) return "python";
  return "text";
}

export function ExportDialog({
  open,
  onClose,
  agentId,
  liveVersion,
  liveDocument,
  dirty,
  tools,
}: {
  open: boolean;
  onClose: () => void;
  agentId: string;
  liveVersion: number;
  liveDocument: unknown;
  dirty: boolean;
  tools: Tool[];
}) {
  const { toast } = useToast();
  const [samples, setSamples] = useState(false);
  const [selected, setSelected] = useState("spec/agent.yaml");
  const recent = useQuery({
    queryKey: qk.runs({ agent: agentId, status: "succeeded", export: true }),
    enabled: open,
    queryFn: async () => (await api.runs.list({ agent_id: agentId, status: "succeeded", limit: 20 })).data,
  });
  const files = useMemo(() => {
    const doc = asRecord(liveDocument) ? liveDocument : {};
    const text = toYamlText(doc);
    const spec = asRecord(asRecord(doc)?.spec);
    const used = new Set<string>([...(Array.isArray(spec?.tools) ? (spec?.tools as unknown[]).filter((t): t is string => typeof t === "string") : [])]);
    const usedTools = tools.filter((t) => used.has(t.name));
    const secrets = new Set<string>();
    const hosts = new Set<string>();
    for (const t of usedTools) {
      const raw = JSON.stringify(t.config);
      for (const m of raw.matchAll(/secrets\.([A-Za-z0-9_.-]+)/g)) secrets.add(m[1] as string);
      const cfg = asRecord(t.config);
      if (typeof cfg?.api_key_secret === "string") secrets.add(cfg.api_key_secret);
      for (const key of ["url", "base_url"]) {
        const v = cfg?.[key];
        if (typeof v === "string") {
          try {
            hosts.add(new URL(v.replace(/\{\{[^}]*\}\}/g, "x")).host);
          } catch {
            /* not a URL */
          }
        }
      }
    }
    return exportFiles(doc, {
      yamlText: text,
      includeSamples: samples,
      samples: (recent.data ?? []).map((r) => r.input),
      secrets: [...secrets],
      hosts: [...hosts],
      forwardingTools: usedTools.filter((t) => asRecord(t.config)?.forward_principal === true).map((t) => t.name),
    });
  }, [liveDocument, samples, recent.data, tools]);
  const tree = useMemo(() => treeOfPaths(files.map((f) => f.path)), [files]);
  const current = files.find((f) => f.path === selected) ?? files[0];
  const folderIds = useMemo(() => {
    const out: string[] = [];
    const walk = (nodes: ReturnType<typeof treeOfPaths>) => nodes.forEach((n) => n.children && (out.push(n.id), walk(n.children)));
    walk(tree);
    return out;
  }, [tree]);

  const download = useMutation({
    mutationFn: () => api.agents.exportZip(agentId, { version: liveVersion, includeRunSamples: samples }),
    onSuccess: ({ blob, filename }) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename ?? `${agentId}-v${liveVersion}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      toast({ title: "Project downloaded", message: `${filename ?? `${agentId}.zip`}. Run it with make run, or deploy it with atliq deploy.` });
      onClose();
    },
    onError: (e) => toast({ kind: "error", title: "Export failed", message: errorMessage(e) }),
  });

  return (
    <Dialog
      open={open}
      onClose={onClose}
      eyebrow="Export"
      title="Export as a code project"
      description={`A standalone repository that behaves like version ${liveVersion}: spec, tools, guardrails, tests, Dockerfile and CI.`}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => download.mutate()} loading={download.isPending}>
            Download project
          </Button>
        </>
      }
    >
      <div className="cx-export">
        {dirty ? <Banner variant="note">The export uses the live version (v{liveVersion}). Unsaved changes in the editor are not included.</Banner> : null}
        <div className="cx-export__grid">
          <div className="cx-export__tree">
            <h3 className="cx-subhead">Files ({files.length})</h3>
            <FileTree aria-label="Files in the exported project" nodes={tree} selectedId={current?.path} onSelect={(id, node) => !node.children && setSelected(id)} defaultExpandedIds={folderIds} />
          </div>
          <div className="cx-export__preview">
            {current ? (
              <>
                <p className="cx-help">
                  <Mono>{current.path}</Mono> · {current.note}
                </p>
                <CodeBlock code={current.content || "(empty file)"} language={languageOf(current.path)} title={current.path} maxHeight={320} wrap />
              </>
            ) : null}
          </div>
        </div>
        <Checkbox label="Include sample inputs from recent runs" description={recent.data ? `Seeds the evaluation dataset with the inputs of ${recent.data.length} recent succeeded run${recent.data.length === 1 ? "" : "s"}. Outputs are not included.` : "Seeds the evaluation dataset with inputs only."} checked={samples} onChange={(e) => setSamples(e.target.checked)} />
        <Banner variant="note">Secrets are not exported. Each {"{{ secrets.name }}"} becomes an environment variable that the project reads; its name appears in .env.example and atliq.toml, never its value.</Banner>
      </div>
    </Dialog>
  );
}
