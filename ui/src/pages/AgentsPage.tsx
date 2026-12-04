import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { parse } from "yaml";
import { Badge, Button, ConfirmDialog, DataTable, EmptyState, IconButton, Menu, Page, PageHeader, SearchField, Segmented, useToast, type DataTableColumn, type MenuEntry, type SortState } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage } from "@/api/errors";
import { qk, useAgents } from "@/api/queries";
import type { Agent } from "@/api/types";
import { useCommands } from "@/app/commands";
import { ErrorState, Mono, RunStatusBadge, TableSkeleton, TimeAgo, useDocumentTitle } from "@/components/common";
import { useUrlParams } from "@/lib/useUrlState";
import { AGENT_TEMPLATES } from "@/spec/templates";

const SORTABLE = ["name", "source", "version", "last_run", "updated"] as const;

function parseSort(raw: string): SortState | null {
  const [key, dir] = raw.split(":");
  if (!key || !(SORTABLE as readonly string[]).includes(key)) return null;
  return { key, direction: dir === "asc" ? "ascending" : "descending" };
}

export default function AgentsPage() {
  useDocumentTitle("Agents");
  const navigate = useNavigate();
  const client = useQueryClient();
  const { toast } = useToast();
  const { openNewAgent } = useCommands();
  const agents = useAgents();
  const [params, setParams] = useUrlParams({ q: "", source: "all", sort: "updated:desc" });
  const [deleting, setDeleting] = useState<Agent | null>(null);

  const rows = useMemo(() => {
    const q = params.q.trim().toLowerCase();
    return (agents.data ?? []).filter((a) => {
      if (params.source !== "all" && a.source !== params.source) return false;
      if (!q) return true;
      return a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q) || (a.description ?? "").toLowerCase().includes(q);
    });
  }, [agents.data, params.q, params.source]);

  const remove = useMutation({
    mutationFn: (agent: Agent) => api.agents.remove(agent.id),
    onMutate: async (agent) => {
      await client.cancelQueries({ queryKey: qk.agents });
      const previous = client.getQueryData<Agent[]>(qk.agents);
      client.setQueryData<Agent[]>(qk.agents, (old) => (old ?? []).filter((a) => a.id !== agent.id));
      return { previous };
    },
    onError: (error, agent, ctx) => {
      client.setQueryData(qk.agents, ctx?.previous);
      toast({ kind: "error", title: `Could not delete ${agent.name}`, message: errorMessage(error) });
    },
    onSuccess: (_d, agent) => toast({ title: "Agent deleted", message: `${agent.name} and its versions are no longer listed. Its runs stay in the history.` }),
    onSettled: () => void client.invalidateQueries({ queryKey: qk.agents }),
  });

  const duplicate = useMutation({
    mutationFn: async (agent: Agent) => {
      const full = await api.agents.get(agent.id);
      const doc = JSON.parse(JSON.stringify(full.definition ?? parse("{}"))) as { metadata?: { id?: string; name?: string } };
      const taken = new Set((agents.data ?? []).map((a) => a.id));
      let id = `${agent.id}-copy`.slice(0, 48);
      for (let i = 2; taken.has(id); i++) id = `${agent.id.slice(0, 40)}-copy-${i}`;
      doc.metadata = { ...(doc.metadata ?? {}), id, name: `${agent.name} (copy)` };
      return api.agents.create(doc as Record<string, unknown>);
    },
    onSuccess: (copy) => {
      void client.invalidateQueries({ queryKey: qk.agents });
      toast({ message: `Created ${copy.name}.` });
      navigate(`/agents/${encodeURIComponent(copy.id)}/edit`);
    },
    onError: (error) => toast({ kind: "error", title: "Could not duplicate the agent", message: errorMessage(error) }),
  });

  const columns: DataTableColumn<Agent>[] = [
    {
      key: "name",
      header: "Agent",
      sortable: true,
      accessor: (a) => a.name.toLowerCase(),
      cell: (a) => (
        <span className="cx-cell-stack">
          <Link to={a.source === "spec" ? `/agents/${encodeURIComponent(a.id)}/edit` : `/projects/${encodeURIComponent(a.project_id ?? a.id)}`} className="cx-cell-title" onClick={(e) => e.stopPropagation()}>
            {a.name}
          </Link>
          <Mono className="cx-cell-sub">{a.id}</Mono>
        </span>
      ),
    },
    { key: "source", header: "Source", sortable: true, accessor: (a) => a.source, cell: (a) => <Badge variant={a.source === "spec" ? "outline" : "neutral"}>{a.source}</Badge> },
    { key: "version", header: "Live", sortable: true, numeric: true, accessor: (a) => a.live_version, cell: (a) => <Mono>v{a.live_version}</Mono> },
    {
      key: "last_run",
      header: "Last run",
      sortable: true,
      accessor: (a) => (a.last_run_at ? Date.parse(a.last_run_at) : null),
      cell: (a) =>
        a.last_run_id ? (
          <span className="cx-cell-inline">
            <RunStatusBadge status={a.last_run_status} />
            <TimeAgo value={a.last_run_at} className="au-muted" />
          </span>
        ) : (
          <span className="au-muted">No runs yet</span>
        ),
    },
    { key: "updated", header: "Updated", sortable: true, accessor: (a) => Date.parse(a.updated_at), cell: (a) => <TimeAgo value={a.updated_at} className="au-muted" /> },
  ];

  const sort = parseSort(params.sort);
  const rowMenu = (a: Agent) => {
    const items: MenuEntry[] = [
      a.source === "spec"
        ? { id: "open", label: "Open in editor", onSelect: () => navigate(`/agents/${encodeURIComponent(a.id)}/edit`) }
        : { id: "open", label: "Open project", onSelect: () => navigate(`/projects/${encodeURIComponent(a.project_id ?? a.id)}`) },
      ...(a.source === "spec" ? [{ id: "test", label: "Run test", shortcut: "R", onSelect: () => navigate(`/agents/${encodeURIComponent(a.id)}/edit?panel=run`) } as MenuEntry] : []),
      { id: "runs", label: "View runs", onSelect: () => navigate(`/runs?agent=${encodeURIComponent(a.id)}`) },
      ...(a.source === "spec" ? [{ id: "dup", label: "Duplicate", onSelect: () => duplicate.mutate(a) } as MenuEntry] : []),
      { type: "separator" },
      { id: "delete", label: "Delete…", danger: true, onSelect: () => setDeleting(a) },
    ];
    return <Menu label={`Actions for ${a.name}`} align="end" items={items} trigger={<IconButton icon="dots" size="sm" variant="ghost" aria-label={`Actions for ${a.name}`} />} />;
  };

  const loading = agents.isPending;
  const empty = !loading && !agents.isError && (agents.data ?? []).length === 0;
  const filtered = !loading && !empty && rows.length === 0;

  return (
    <Page>
      <PageHeader
        eyebrow="01 — Agents"
        title="Agents"
        description="Spec agents you design and edit here, and code projects you deploy with the SDK."
        actions={
          <Button onClick={() => openNewAgent()} arrow>
            New agent
          </Button>
        }
      />
      {agents.isError ? (
        <ErrorState error={agents.error} onRetry={() => void agents.refetch()} title="Agents could not be loaded" />
      ) : empty ? (
        <EmptyState
          eyebrow="Fig. 1. Empty"
          title="No agents yet"
          description="Start from a template: each one opens in the visual editor with a workflow you can run right away."
          actions={<Button onClick={() => openNewAgent()}>New agent</Button>}
          suggestions={AGENT_TEMPLATES.map((t) => ({ title: t.title, description: t.description, onClick: () => openNewAgent(t.id), as: "button" as const }))}
        />
      ) : (
        <section aria-label="Agents">
          <div className="cx-filterbar">
            <SearchField label="Filter agents" placeholder="Filter by name or id" hotkey value={params.q} onValueChange={(v) => setParams({ q: v })} onClear={() => setParams({ q: "" })} className="cx-filterbar__search" />
            <Segmented aria-label="Source" size="sm" value={params.source} onValueChange={(v) => setParams({ source: v })} options={[{ value: "all", label: "All" }, { value: "spec", label: "Spec" }, { value: "project", label: "Project" }]} />
            <span className="cx-filterbar__count au-muted" aria-live="polite">
              {loading ? "" : `${rows.length} of ${agents.data?.length ?? 0}`}
            </span>
          </div>
          {loading ? (
            <TableSkeleton label="Loading agents" />
          ) : filtered ? (
            <EmptyState
              compact
              title="No agents match"
              description={params.q ? `Nothing matches "${params.q}"${params.source !== "all" ? ` among ${params.source} agents` : ""}.` : `There are no ${params.source} agents.`}
              actions={<Button variant="secondary" onClick={() => setParams({ q: "", source: "all" })}>Clear filters</Button>}
            />
          ) : (
            <DataTable
              className="cx-table--agents"
              aria-label="Agents"
              columns={columns}
              rows={rows}
              rowKey={(a) => a.id}
              rowLabel={(a) => a.name}
              sort={sort}
              manualSort={false}
              onSortChange={(s) => setParams({ sort: s ? `${s.key}:${s.direction === "ascending" ? "asc" : "desc"}` : "updated:desc" })}
              onRowClick={(a) => navigate(a.source === "spec" ? `/agents/${encodeURIComponent(a.id)}/edit` : `/projects/${encodeURIComponent(a.project_id ?? a.id)}`)}
              actions={rowMenu}
            />
          )}
        </section>
      )}
      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name ?? "agent"}?`}
        description={deleting ? `This removes ${deleting.name} (${deleting.id}) and its ${deleting.live_version} version${deleting.live_version === 1 ? "" : "s"} from the console and the API. Past runs stay in the history.` : undefined}
        confirmLabel="Delete agent"
        confirmName={deleting?.id}
        onConfirm={() => {
          if (deleting) remove.mutate(deleting);
          setDeleting(null);
        }}
      />
    </Page>
  );
}
