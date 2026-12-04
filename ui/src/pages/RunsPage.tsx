import { useMemo } from "react";
import { Link, useNavigate } from "react-router";
import { Button, Chip, DataTable, EmptyState, LoadMore, Page, PageHeader, SearchField, Select, type DataTableColumn, type SortState } from "@atliq/ui";
import { useAgents, useRunsInfinite } from "@/api/queries";
import { RUN_STATUSES, type Run } from "@/api/types";
import { ErrorState, Mono, RunStatusBadge, TableSkeleton, TimeAgo, useDocumentTitle } from "@/components/common";
import { cost, duration, shortId, statusLabel } from "@/lib/format";
import { useUrlParams } from "@/lib/useUrlState";
import { principalOf } from "@/api/types";

const SINCE: Record<string, { label: string; ms: number }> = {
  "1h": { label: "Last hour", ms: 3_600_000 },
  "24h": { label: "Last 24 hours", ms: 86_400_000 },
  "7d": { label: "Last 7 days", ms: 7 * 86_400_000 },
  "30d": { label: "Last 30 days", ms: 30 * 86_400_000 },
};

function runMs(run: Run): number | null {
  if (!run.started_at) return null;
  const end = run.finished_at ? Date.parse(run.finished_at) : Date.now();
  return end - Date.parse(run.started_at);
}

export default function RunsPage() {
  useDocumentTitle("Runs");
  const navigate = useNavigate();
  const agents = useAgents();
  const [params, setParams] = useUrlParams({ agent: "", status: "", since: "", q: "", sort: "created:desc" });
  const statuses = params.status ? params.status.split(",").filter(Boolean) : [];
  // The cut-off is computed when the filter changes, not on every render, so the query key stays stable.
  // eslint-disable-next-line react-hooks/purity
  const sinceIso = useMemo(() => (SINCE[params.since] ? new Date(Date.now() - (SINCE[params.since]?.ms ?? 0)).toISOString() : ""), [params.since]);
  const query = useRunsInfinite({ agent: params.agent, status: params.status, q: params.q.trim(), since: sinceIso });
  const rows = useMemo(() => query.data?.pages.flatMap((p) => p.data) ?? [], [query.data]);
  const filtered = !!(params.agent || params.status || params.since || params.q);

  const toggle = (status: string) => {
    const next = statuses.includes(status) ? statuses.filter((s) => s !== status) : [...statuses, status];
    setParams({ status: next.join(",") });
  };

  const columns: DataTableColumn<Run>[] = [
    {
      key: "id",
      header: "Run",
      mono: true,
      accessor: (r) => r.id,
      cell: (r) => (
        <Link to={`/runs/${encodeURIComponent(r.id)}`} className="cx-cell-title cx-mono" title={r.id} onClick={(e) => e.stopPropagation()}>
          {shortId(r.id, 14, 4)}
        </Link>
      ),
    },
    { key: "agent", header: "Agent", sortable: true, accessor: (r) => r.agent_id, cell: (r) => <span className="cx-cell-stack"><span>{r.agent_id}</span><Mono className="cx-cell-sub">v{r.version}{r.source === "project" ? " · project" : ""}</Mono></span> },
    { key: "status", header: "Status", sortable: true, accessor: (r) => r.status, cell: (r) => <RunStatusBadge status={r.status} /> },
    { key: "principal", header: "Principal", accessor: (r) => principalOf(r)?.id ?? "", cell: (r) => <Mono>{principalOf(r)?.id ?? r.created_by ?? "-"}</Mono> },
    { key: "created", header: "Started", sortable: true, accessor: (r) => Date.parse(r.created_at), cell: (r) => <TimeAgo value={r.created_at} className="au-muted" /> },
    { key: "duration", header: "Duration", numeric: true, sortable: true, accessor: (r) => runMs(r) ?? -1, cell: (r) => <span>{r.status === "waiting_approval" ? "paused" : duration(runMs(r))}</span> },
    { key: "cost", header: "Cost", numeric: true, sortable: true, accessor: (r) => r.cost ?? 0, cell: (r) => <span>{cost(r.cost)}</span> },
  ];
  const [sk, sd] = params.sort.split(":");
  const sort: SortState | null = sk ? { key: sk, direction: sd === "asc" ? "ascending" : "descending" } : null;

  return (
    <Page>
      <PageHeader eyebrow="03 — Runs" title="Runs" description="Every run, newest first. Open one to see its steps, tool calls, guardrail checks and approvals." actions={<Button variant="secondary" onClick={() => navigate("/agents")}>Start from an agent</Button>} />
      <div className="cx-filterbar">
        <SearchField label="Search by run id" placeholder="Run id prefix" hotkey value={params.q} onValueChange={(v) => setParams({ q: v })} onClear={() => setParams({ q: "" })} className="cx-filterbar__search" />
        <Select aria-label="Agent" value={params.agent} onChange={(e) => setParams({ agent: e.target.value })} className="cx-filterbar__select">
          <option value="">All agents</option>
          {(agents.data ?? []).map((a) => (
            <option key={a.id} value={a.id}>{a.name}</option>
          ))}
        </Select>
        <Select aria-label="Date" value={params.since} onChange={(e) => setParams({ since: e.target.value })} className="cx-filterbar__select">
          <option value="">Any time</option>
          {Object.entries(SINCE).map(([k, v]) => (
            <option key={k} value={k}>{v.label}</option>
          ))}
        </Select>
      </div>
      <div className="cx-chips" role="group" aria-label="Status">
        {RUN_STATUSES.map((s) => (
          <Chip key={s} pressed={statuses.includes(s)} onPressedChange={() => toggle(s)}>{statusLabel(s)}</Chip>
        ))}
        {filtered ? <Button size="sm" variant="ghost" onClick={() => setParams({ agent: "", status: "", since: "", q: "" })}>Clear filters</Button> : null}
        <span className="cx-filterbar__count au-muted" aria-live="polite">{query.isPending ? "" : `${rows.length}${query.hasNextPage ? "+" : ""} runs`}</span>
      </div>
      {query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} title="Runs could not be loaded" />
      ) : query.isPending ? (
        <TableSkeleton label="Loading runs" />
      ) : rows.length === 0 ? (
        <EmptyState
          eyebrow="Fig. 1. Empty"
          title={filtered ? "No runs match these filters" : "No runs yet"}
          description={filtered ? "Widen the date range or clear a filter." : "Open an agent in the editor and press Run test, or start a run from the API."}
          actions={filtered ? <Button variant="secondary" onClick={() => setParams({ agent: "", status: "", since: "", q: "" })}>Clear filters</Button> : <Button onClick={() => navigate("/agents")}>Go to agents</Button>}
        />
      ) : (
        <>
          <DataTable
            aria-label="Runs"
            columns={columns}
            rows={rows}
            rowKey={(r) => r.id}
            rowLabel={(r) => r.id}
            sort={sort}
            onSortChange={(s) => setParams({ sort: s ? `${s.key}:${s.direction === "ascending" ? "asc" : "desc"}` : "created:desc" })}
            onRowClick={(r) => navigate(`/runs/${encodeURIComponent(r.id)}`)}
          />
          <LoadMore hasMore={!!query.hasNextPage} loading={query.isFetchingNextPage} onLoadMore={() => void query.fetchNextPage()} shown={rows.length} />
        </>
      )}
    </Page>
  );
}
