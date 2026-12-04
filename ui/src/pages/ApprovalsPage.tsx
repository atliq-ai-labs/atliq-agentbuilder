import { useCallback, useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { Banner, Button, EmptyState, JsonViewer, KeyValue, Page, PageHeader, Panel, Segmented, Skeleton, Tab, TabList, TabPanel, Tabs } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { qk, useApprovals } from "@/api/queries";
import type { Approval } from "@/api/types";
import { useRegisterCommands } from "@/app/commands";
import { ApprovalDecision, approvedCount, PolicyOutcomeList } from "@/components/ApprovalDecision";
import { ApprovalStatusBadge, ErrorState, Mono, TableSkeleton, TimeAgo, useDocumentTitle, useNow } from "@/components/common";
import { ageShort, timeLeft } from "@/lib/format";
import { useUrlParams } from "@/lib/useUrlState";
import { asRecord } from "@/spec/types";

/** True for a non-empty object or array: an empty one has nothing to show in a panel. */
function hasEntries(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  const rec = asRecord(value);
  return rec ? Object.keys(rec).length > 0 : value !== undefined && value !== null;
}

function ApprovalRow({ a, selected, onSelect, now }: { a: Approval; selected: boolean; onSelect: () => void; now: number }) {
  const need = a.approvals_required ?? 1;
  return (
    <li>
      <button type="button" className={selected ? "cx-inbox__row is-selected" : "cx-inbox__row"} onClick={onSelect} aria-current={selected ? "true" : undefined} data-testid="approval-row">
        <span className="cx-inbox__top">
          <span className="cx-inbox__title">{a.title ?? "Approval"}</span>
          {a.status === "pending" ? <span className="cx-inbox__age cx-mono" title="Age">{ageShort(a.created_at, now)}</span> : <ApprovalStatusBadge status={a.status} />}
        </span>
        <span className="cx-inbox__meta">
          <span>{a.agent_id ?? "agent"}</span>
          <span aria-hidden="true">·</span>
          <span className="cx-mono">{approvedCount(a)} of {need} approval{need === 1 ? "" : "s"}</span>
          {a.roles?.length ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{a.roles.join(", ")}</span>
            </>
          ) : null}
        </span>
      </button>
    </li>
  );
}

function Detail({ id, onDecided }: { id: string; onDecided: (a: Approval) => void }) {
  const query = useQuery({ queryKey: qk.approval(id), queryFn: () => api.approvals.get(id), refetchInterval: (q) => (q.state.data?.status === "pending" ? 6000 : false) });
  const steps = useQuery({ queryKey: ["approval-run", query.data?.run_id], enabled: !!query.data?.run_id, queryFn: () => api.runs.get(query.data?.run_id as string) });
  if (query.isPending) return <Skeleton variant="block" height={320} />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} title="The approval could not be loaded" />;
  const a = query.data;
  const evidence = asRecord(a.evidence);
  const payload = asRecord(a.payload);
  const need = a.approvals_required ?? 1;
  return (
    <article className="cx-inbox__detail" aria-label={a.title ?? "Approval"} data-testid="approval-detail">
      <header className="cx-inbox__dhead">
        <div>
          <span className="au-page-header__eyebrow">{a.kind === "tool_call" ? "Tool call" : a.kind === "budget" ? "Budget" : "Workflow step"} · {a.step_id}</span>
          <h2 className="cx-inbox__dtitle">{a.title ?? "Approval"}</h2>
          {a.summary ? <p className="cx-inbox__summary">{a.summary}</p> : null}
        </div>
        <div className="cx-row">
          <ApprovalStatusBadge status={a.status} size="md" />
          <Link to={`/runs/${encodeURIComponent(a.run_id)}`} className="cx-link cx-mono">Open run</Link>
        </div>
      </header>

      {a.status !== "pending" ? (
        <Banner variant="note" title={`This approval is ${a.status}`}>
          {a.decided_by?.length ? `Decided by ${a.decided_by.join(", ")}` : "No one decided it."}
          {a.decided_at ? <> <TimeAgo value={a.decided_at} />.</> : "."}
          {a.decision_comment ? ` Comment: ${a.decision_comment}` : ""}
        </Banner>
      ) : null}

      <div className={a.status === "pending" ? "cx-inbox__cols has-decision" : "cx-inbox__cols"}>
      <Tabs defaultValue="evidence" className="cx-inbox__tabs">
        <TabList>
          <Tab value="evidence">Evidence</Tab>
          <Tab value="policy">Policy outcome</Tab>
          <Tab value="history" count={(a.decisions ?? []).length || undefined}>Decisions</Tab>
        </TabList>
        <TabPanel value="evidence">
          <div className="cx-inbox__panels">
            {payload ? (
              <Panel fig="Fig. 1." title={a.kind === "tool_call" ? "Tool call" : "Payload to decide"}>
                <JsonViewer value={a.payload} defaultExpandedDepth={3} />
              </Panel>
            ) : null}
            {evidence?.input !== undefined ? (
              <Panel fig="Fig. 2." title="Run input">
                <JsonViewer value={evidence.input} defaultExpandedDepth={2} />
              </Panel>
            ) : null}
            {hasEntries(evidence?.steps) ? (
              <Panel fig="Fig. 3." title="Step outputs">
                <JsonViewer value={evidence?.steps} defaultExpandedDepth={2} />
              </Panel>
            ) : evidence && evidence.input === undefined && evidence.steps === undefined ? (
              <Panel fig="Fig. 2." title="Evidence">
                <JsonViewer value={evidence} defaultExpandedDepth={2} />
              </Panel>
            ) : null}
            {steps.data ? (
              <p className="cx-help">
                Run for <Mono>{steps.data.principal && asRecord(steps.data.principal)?.id ? String(asRecord(steps.data.principal)?.id) : (a.requested_by ?? "unknown")}</Mono> on agent <Mono>{steps.data.agent_id}</Mono>.
              </p>
            ) : null}
          </div>
        </TabPanel>
        <TabPanel value="policy">
          <Panel fig="Fig. 4." title="Policy outcome">
            <PolicyOutcomeList approval={a} />
            {a.policy?.editable?.length ? <KeyValue items={[{ key: "Editable fields", value: a.policy.editable.join(", "), mono: true }]} /> : null}
          </Panel>
          <p className="cx-help cx-block">
            {need > 1 ? `${need} distinct approvers are needed.` : "One approval is needed."} {a.expires_at ? `Expires ${timeLeft(a.expires_at)}.` : ""}
          </p>
        </TabPanel>
        <TabPanel value="history">
          {(a.decisions ?? []).length ? (
            <ul className="cx-decisions">
              {(a.decisions ?? []).map((d, i) => (
                <li key={i}>
                  <Mono>{d.approver}</Mono> {d.decision === "reject" ? "rejected" : d.decision === "edit" ? "edited and approved" : "approved"}
                  {d.at ? <> <TimeAgo value={d.at} className="au-muted" /></> : null}
                  {d.comment ? <span className="au-muted"> : {d.comment}</span> : null}
                  {d.edits ? <JsonViewer value={d.edits} defaultExpandedDepth={1} /> : null}
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact title="No decisions yet" description="Decisions appear here as approvers act." />
          )}
        </TabPanel>
      </Tabs>

      {a.status === "pending" ? (
        <Panel fig="Fig. 5." title="Your decision" className="cx-inbox__decide">
          <ApprovalDecision approval={a} onDecided={onDecided} />
        </Panel>
      ) : null}
      </div>
    </article>
  );
}

export default function ApprovalsPage() {
  useDocumentTitle("Approvals");
  const [params, setParams] = useUrlParams({ status: "pending", id: "" });
  const now = useNow();
  const list = useApprovals({ status: params.status === "pending" ? "pending" : undefined });
  const rows = useMemo(() => {
    const all = list.data ?? [];
    return params.status === "decided" ? all.filter((a) => a.status !== "pending") : all;
  }, [list.data, params.status]);
  const selected = rows.find((r) => r.id === params.id) ?? null;

  // With a list and no selection, open the first item on wide screens only (phones show the list first).
  useEffect(() => {
    if (!params.id && rows.length && window.matchMedia("(min-width: 901px)").matches) setParams({ id: rows[0]?.id ?? "" });
  }, [params.id, rows, setParams]);

  const move = useCallback(
    (delta: number) => {
      if (!rows.length) return;
      const i = Math.max(0, rows.findIndex((r) => r.id === params.id));
      const next = rows[Math.min(rows.length - 1, Math.max(0, i + delta))];
      if (next) setParams({ id: next.id });
    },
    [rows, params.id, setParams],
  );
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable='true'], .cm-editor, [role='dialog']")) return;
      if (e.key === "j") move(1);
      else if (e.key === "k") move(-1);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [move]);
  useRegisterCommands("approvals", [], [
    { keys: ["J"], label: "Next approval", group: "Approvals" },
    { keys: ["K"], label: "Previous approval", group: "Approvals" },
  ]);

  const onDecided = (a: Approval) => {
    if (a.status === "pending") return; // more approvers are needed: stay on it
    // The next pending item opens.
    const pending = rows.filter((r) => r.status === "pending" && r.id !== a.id);
    const idx = rows.findIndex((r) => r.id === a.id);
    const next = pending.find((r) => rows.indexOf(r) > idx) ?? pending[0];
    setParams({ id: next?.id ?? "" });
  };

  const pendingCount = (list.data ?? []).filter((a) => a.status === "pending").length;
  return (
    <Page>
      <PageHeader
        eyebrow="04 — Approvals"
        title="Approvals"
        description="Decisions that runs are waiting for. Check the evidence and the policy outcome, then approve, edit and approve, or reject."
        actions={
          <Segmented
            aria-label="Show"
            value={params.status}
            onValueChange={(v) => setParams({ status: v, id: "" })}
            options={[
              { value: "pending", label: "Pending" },
              { value: "decided", label: "Decided" },
              { value: "all", label: "All" },
            ]}
          />
        }
      />
      {list.isError ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Approvals could not be loaded" />
      ) : list.isPending ? (
        <TableSkeleton label="Loading approvals" />
      ) : rows.length === 0 ? (
        <EmptyState
          eyebrow="Fig. 1. Empty"
          title={params.status === "pending" ? "Nothing is waiting for you" : "No approvals here"}
          description={params.status === "pending" ? "When a run reaches an approval step it appears here. Run a test of an agent with an approval step to see one." : "Decided approvals appear here."}
          actions={params.status === "pending" ? <Link to="/agents"><Button tabIndex={-1}>Open agents</Button></Link> : <Button variant="secondary" onClick={() => setParams({ status: "pending" })}>Show pending</Button>}
        />
      ) : (
        <div className={params.id ? "cx-inbox has-selection" : "cx-inbox"}>
          <nav className="cx-inbox__list" aria-label="Approvals">
            <p className="cx-inbox__count cx-mono" aria-live="polite">{params.status === "pending" ? `${rows.length} pending` : `${rows.length} shown, ${pendingCount} pending`}</p>
            <ul>
              {rows.map((a) => (
                <ApprovalRow key={a.id} a={a} now={now} selected={a.id === selected?.id} onSelect={() => setParams({ id: a.id })} />
              ))}
            </ul>
          </nav>
          <div className="cx-inbox__main">
            {params.id ? (
              <>
                <Button variant="ghost" size="sm" className="cx-inbox__back" onClick={() => setParams({ id: "" })}>Back to the list</Button>
                <Detail key={params.id} id={params.id} onDecided={onDecided} />
              </>
            ) : (
              <EmptyState compact title="Select an approval" description="Use J and K to move through the list." />
            )}
          </div>
        </div>
      )}
    </Page>
  );
}
