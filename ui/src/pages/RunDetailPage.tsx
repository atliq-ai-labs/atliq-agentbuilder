import { PageSkeleton } from "@/app/PageSkeleton";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { Badge, Banner, Icon, Button, ConfirmDialog, EmptyState, JsonViewer, Page, PageHeader, Panel, Skeleton, Stat, StatGrid, Tab, TabList, TabPanel, Tabs, Timeline, useToast, type StatusKey, type TimelineEvent } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage, isApiError } from "@/api/errors";
import { patchRunInCache, qk, useRun, useRunSteps, useTools } from "@/api/queries";
import { queryLogUrl } from "@/api/rag";
import { getConfig } from "@/lib/config";
import { followRunEvents, type FollowState, type RunEvent } from "@/api/sse";
import { ACTIVE_RUN_STATUSES, principalOf, runError, type ModelCall, type Run, type RunStep, type ToolCall } from "@/api/types";
import { CopyButton, ErrorState, Mono, RunStatusBadge, TimeAgo, useDocumentTitle, useNow, stepStatusKey } from "@/components/common";
import { PolicyOutcomeList } from "@/components/ApprovalDecision";
import { clockTime, compactNumber, cost, duration, fullTime, inlineJson } from "@/lib/format";
import { useUrlParam } from "@/lib/useUrlState";
import { asRecord } from "@/spec/types";

const CONNECTION: Record<FollowState, string> = {
  connecting: "Connecting",
  live: "Live",
  reconnecting: "Reconnecting",
  waiting: "Paused for a decision",
  closed: "Up to date",
};

const TYPE_LABEL: Record<string, string> = { llm: "LLM", agent: "Agent", tool: "Tool", branch: "Branch", approval: "Approval", end: "End" };

export default function RunDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const { toast } = useToast();
  const run = useRun(id);
  const live = !!run.data && ACTIVE_RUN_STATUSES.includes(run.data.status);
  const steps = useRunSteps(id, live);
  const [tab, setTab] = useUrlParam("tab", "timeline");
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [conn, setConn] = useState<FollowState>("connecting");
  const [cancelOpen, setCancelOpen] = useState(false);
  const now = useNow();
  useDocumentTitle(id ? `Run ${id.slice(0, 12)}` : "Run");

  // Follow the event stream: past events replay first, then new ones arrive; the stream pauses at an approval.
  useEffect(() => {
    if (!id) return undefined;
    const ac = new AbortController();
    let list: RunEvent[] = [];
    setEvents([]);
    void followRunEvents({
      runId: id,
      signal: ac.signal,
      getStatus: async () => (await api.runs.get(id)).status,
      onState: setConn,
      onEvent: (event) => {
        list = [...list, event];
        setEvents(list);
        if (event.type === "run.status" || event.type.startsWith("step.") || event.type.startsWith("approval.") || event.type === "tool.result") {
          if (event.type.startsWith("approval.")) void client.invalidateQueries({ queryKey: ["approval"] });
          void client.invalidateQueries({ queryKey: qk.run(id) });
          void client.invalidateQueries({ queryKey: qk.runSteps(id) });
        }
      },
    });
    return () => ac.abort();
  }, [id, client]);

  const cancel = useMutation({
    mutationFn: () => api.runs.cancel(id as string),
    onSuccess: (r) => {
      patchRunInCache(client, r);
      toast({ title: "Cancel requested", message: "The run stops after the step in progress." });
    },
    onError: (e) => toast({ kind: "error", title: "Could not cancel", message: errorMessage(e) }),
  });
  const rerun = useMutation({
    mutationFn: (r: Run) => {
      const p = principalOf(r);
      return api.runs.create(r.agent_id, { input: r.input ?? {}, principal: p ? { id: p.id, roles: p.roles, claims: p.claims } : undefined, metadata: { rerun_of: r.id } });
    },
    onSuccess: (created) => {
      void client.invalidateQueries({ queryKey: ["runs"] });
      toast({ title: "Run started", message: "A new run with the same input is on its way." });
      navigate(`/runs/${encodeURIComponent(created.id)}`);
    },
    onError: (e) => toast({ kind: "error", title: "Could not re-run", message: errorMessage(e) }),
  });
  const resume = useMutation({
    mutationFn: () => api.runs.resume(id as string),
    onSuccess: (r) => {
      patchRunInCache(client, r);
      toast({ title: "Resumed", message: "The run continues from its last checkpoint." });
    },
    onError: (e) => toast({ kind: "error", title: "Could not resume", message: errorMessage(e) }),
  });

  if (run.isError) {
    const missing = isApiError(run.error) && run.error.status === 404;
    return (
      <Page>
        {missing ? (
          <EmptyState eyebrow="404 — Run" title="That run does not exist" description={`No run has the id ${id ?? ""}.`} actions={<Link to="/runs"><Button tabIndex={-1}>Back to runs</Button></Link>} />
        ) : (
          <ErrorState error={run.error} onRetry={() => void run.refetch()} title="The run could not be loaded" />
        )}
      </Page>
    );
  }
  if (!run.data) {
    return <PageSkeleton />;
  }
  const r = run.data;
  const err = runError(r);
  const principal = principalOf(r);
  const stepRows = steps.data?.data ?? [];
  const waiting = stepRows.find((s) => s.status === "waiting" && s.approval_id);
  const budgetWarnings = events.filter((e) => e.type === "budget.warning");
  const total = r.started_at ? (r.finished_at ? Date.parse(r.finished_at) : now) - Date.parse(r.started_at) : null;
  const tokens = (r.usage?.input_tokens ?? 0) + (r.usage?.output_tokens ?? 0);
  const canCancel = ACTIVE_RUN_STATUSES.includes(r.status);
  const canResume = r.source === "project" && r.status === "failed";

  return (
    <Page>
      <PageHeader
        eyebrow="03 — Runs"
        title={r.agent_id}
        title2={`v${r.version}${r.source === "project" ? " · project" : ""}`}
        description={
          <span className="cx-row">
            <RunStatusBadge status={r.status} size="md" />
            <Mono>{r.id}</Mono>
            <CopyButton text={r.id} label="Copy run id" />
            <span className="au-muted cx-count" role="status" aria-live="polite">{CONNECTION[conn]}</span>
          </span>
        }
        actions={
          <div className="cx-row">
            {canCancel ? <Button variant="secondary" onClick={() => setCancelOpen(true)} loading={cancel.isPending}>Cancel run</Button> : null}
            {canResume ? <Button variant="secondary" onClick={() => resume.mutate()} loading={resume.isPending}>Resume</Button> : null}
            <Button onClick={() => rerun.mutate(r)} loading={rerun.isPending} arrow>Re-run with the same input</Button>
          </div>
        }
      />

      {r.status === "failed" && err ? (
        <Banner variant="alert" title={err.code ?? "The run failed"} className="cx-block">
          {err.message ?? "No message was recorded."}
          {err.step_id ? <> Step <Mono>{err.step_id}</Mono>.</> : null}
        </Banner>
      ) : null}
      {r.status === "cancelled" ? <Banner variant="note" title="Cancelled" className="cx-block">The run was cancelled before it finished.</Banner> : null}
      {r.status === "waiting_approval" ? (
        <Banner
          variant="note"
          title="Waiting for an approval"
          className="cx-block"
          actions={<Link to={waiting?.approval_id ? `/approvals?id=${encodeURIComponent(waiting.approval_id)}` : "/approvals"}><Button size="sm" variant="secondary" tabIndex={-1}>Open the approval</Button></Link>}
        >
          The run is paused at step <Mono>{r.current_step ?? "?"}</Mono> and continues as soon as a permitted approver decides.
        </Banner>
      ) : null}
      {budgetWarnings.map((e) => (
        <Banner key={e.seq} variant="hatch" title="Budget warning" className="cx-block">
          {String(e.kind)} is at {String(e.used)} of {String(e.limit)}.
        </Banner>
      ))}

      <StatGrid cells="sm" boxed className="cx-block" aria-label="Run summary">
        <Stat label="Status" value={<RunStatusBadge status={r.status} size="md" />} />
        <Stat label="Started" value={<TimeAgo value={r.started_at ?? r.created_at} />} note={fullTime(r.started_at ?? r.created_at)} />
        <Stat label="Duration" value={r.status === "waiting_approval" ? "Paused" : duration(total)} note={r.active_ms ? `${duration(r.active_ms)} active` : undefined} />
        <Stat label="Usage" value={compactNumber(tokens)} unit="tokens" note={`${r.usage?.model_calls ?? 0} model, ${r.usage?.tool_calls ?? 0} tool calls`} />
        <Stat label="Cost" value={cost(r.cost)} />
        <Stat label="Principal" value={principal?.id ?? r.created_by ?? "-"} mono note={principal?.roles.length ? principal.roles.join(", ") : `created by ${r.created_by ?? "unknown"}`} />
        <Stat label="Trace" value={r.trace_id ? `${r.trace_id.slice(0, 8)}…` : "-"} mono note={r.trace_id ? <span className="cx-row"><span title={r.trace_id}>copy full id</span><CopyButton text={r.trace_id} label="Copy trace id" /></span> : undefined} />
      </StatGrid>

      <Tabs value={tab} onValueChange={setTab}>
        <TabList>
          <Tab value="timeline" count={stepRows.length || undefined}>Timeline</Tab>
          <Tab value="data">Input and output</Tab>
          {r.source === "project" ? <Tab value="logs">Logs</Tab> : null}
        </TabList>
        <TabPanel value="timeline">
          <TimelinePanel run={r} steps={stepRows} loading={steps.isPending} error={steps.error} events={events} />
        </TabPanel>
        <TabPanel value="data">
          <div className="cx-split">
            <Panel fig="Fig. 1." title="Input"><JsonViewer value={r.input ?? null} defaultExpandedDepth={3} /></Panel>
            <Panel fig="Fig. 2." title="Output">{r.status === "failed" ? <JsonViewer value={r.error ?? null} defaultExpandedDepth={3} /> : <JsonViewer value={r.output ?? null} defaultExpandedDepth={3} />}</Panel>
          </div>
          {Object.keys(r.metadata ?? {}).length ? <Panel fig="Fig. 3." title="Metadata" className="cx-block"><JsonViewer value={r.metadata} defaultExpandedDepth={2} /></Panel> : null}
        </TabPanel>
        {r.source === "project" ? (
          <TabPanel value="logs">
            <LogsPanel run={r} active={tab === "logs"} />
          </TabPanel>
        ) : null}
      </Tabs>

      <ConfirmDialog
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        onConfirm={() => {
          setCancelOpen(false);
          cancel.mutate();
        }}
        title={`Cancel ${r.id.slice(0, 16)}…?`}
        description="The run stops after the step in progress. Work already done is kept in the history; a cancelled run cannot be resumed."
        confirmLabel="Cancel run"
        cancelLabel="Keep running"
        confirmName={undefined}
      />
    </Page>
  );
}

// ------------------------------------------------------------------------------------------------ timeline

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="cx-detail__section">
      <h4 className="cx-subhead">{title}</h4>
      {children}
    </section>
  );
}

function messagesOf(call: ModelCall): { role: string; content: string }[] {
  const req = asRecord(call.request);
  const list = Array.isArray(req?.messages) ? (req?.messages as unknown[]) : [];
  return list.map((m) => ({ role: String(asRecord(m)?.role ?? "?"), content: String(asRecord(m)?.content ?? "") }));
}

function ModelCalls({ calls }: { calls: ModelCall[] }) {
  return (
    <>
      {calls.map((c, i) => {
        const resp = asRecord(c.response);
        return (
          <div key={c.id} className="cx-call">
            <div className="cx-call__head">
              <Mono>model call {i + 1}</Mono>
              <span className="au-muted">{c.model_alias}{c.model ? ` (${c.model})` : ""}</span>
              <span className="cx-grow" />
              <span className="au-muted cx-count">{c.prompt_tokens ?? 0} in, {c.completion_tokens ?? 0} out{c.latency_ms != null ? `, ${duration(c.latency_ms)}` : ""}</span>
            </div>
            <ol className="cx-messages" aria-label="Messages sent">
              {messagesOf(c).map((m, j) => (
                <li key={j}>
                  <span className="cx-messages__role">{m.role}</span>
                  <pre className="cx-pre">{m.content}</pre>
                </li>
              ))}
              {resp ? (
                <li>
                  <span className="cx-messages__role">assistant</span>
                  <pre className="cx-pre">{String(resp.text ?? "") || inlineJson(resp.tool_calls, 400)}</pre>
                </li>
              ) : null}
            </ol>
          </div>
        );
      })}
    </>
  );
}

/** "Open in query log": a knowledge tool call, as Enterprise RAG logged it (only when the platform is configured). */
export function QueryLogLink({ call }: { call: ToolCall }) {
  const { ragUrl } = getConfig();
  const tools = useTools();
  if (!ragUrl || call.tool_type !== "knowledge") return null;
  const tool = tools.data?.find((t) => t.name === call.tool_name);
  const collection = typeof tool?.config.collection === "string" ? tool.config.collection : "";
  const args = asRecord(call.args);
  const query = typeof args?.query === "string" ? args.query : "";
  return (
    <a className="cx-link" href={queryLogUrl(ragUrl, collection, query)} data-testid="open-query-log">
      Open in query log
    </a>
  );
}

function ToolCalls({ calls }: { calls: ToolCall[] }) {
  return (
    <>
      {calls.map((c) => (
        <div key={c.id} className="cx-call">
          <div className="cx-call__head">
            <Mono>{c.tool_name}</Mono>
            <Badge variant="outline">{c.tool_type}</Badge>
            {c.error ? <Badge variant="solid">failed</Badge> : null}
            <QueryLogLink call={c} />
            <span className="cx-grow" />
            <span className="au-muted cx-count">{c.attempts ?? 1} attempt{(c.attempts ?? 1) === 1 ? "" : "s"}{c.latency_ms != null ? `, ${duration(c.latency_ms)}` : ""}</span>
          </div>
          <div className="cx-split cx-split--tight">
            <div><h5 className="cx-subhead">Arguments</h5><JsonViewer value={c.args ?? {}} defaultExpandedDepth={2} /></div>
            <div><h5 className="cx-subhead">{c.error ? "Error" : "Result"}</h5><JsonViewer value={(c.error ?? c.result ?? null) as unknown} defaultExpandedDepth={2} /></div>
          </div>
          {c.idempotency_key ? (
            <p className="cx-help">Idempotency key <Mono className="cx-wrap">{c.idempotency_key}</Mono></p>
          ) : null}
        </div>
      ))}
    </>
  );
}

function ApprovalDetail({ approvalId }: { approvalId: string }) {
  const approval = useQuery({ queryKey: qk.approval(approvalId), queryFn: () => api.approvals.get(approvalId) });
  if (approval.isPending) return <Skeleton variant="text" width={240} />;
  if (approval.isError) return <p className="cx-help">The approval could not be loaded: {errorMessage(approval.error)}</p>;
  const a = approval.data;
  return (
    <div className="cx-detail__stack">
      <p>
        <strong>{a.title ?? "Approval"}</strong> <Badge variant={a.status === "pending" ? "outline" : "solid"}>{a.status}</Badge>{" "}
        <Link to={`/approvals?id=${encodeURIComponent(a.id)}`} className="cx-link">Open in the inbox</Link>
      </p>
      {a.summary ? <p className="cx-help">{a.summary}</p> : null}
      <h5 className="cx-subhead">Policy outcome</h5>
      <PolicyOutcomeList approval={a} />
      <h5 className="cx-subhead">Decisions</h5>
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
        <p className="cx-help">No decision yet.</p>
      )}
    </div>
  );
}

function StepDetail({ step }: { step: RunStep }) {
  const [open, setOpen] = useState(false);
  const err = step.error;
  return (
    <details className="cx-disclosure cx-step" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{open ? "Hide details" : "Show details"}</summary>
      {open ? (
        <div className="cx-detail__stack">
          {err ? <Banner variant="alert" title={String(err.code ?? "Step failed")}>{String(err.message ?? "")}</Banner> : null}
          {step.rendered_input != null ? (
            <Section title="Rendered input"><JsonViewer value={step.rendered_input} defaultExpandedDepth={2} /></Section>
          ) : null}
          {(step.model_calls ?? []).length ? <Section title="Messages"><ModelCalls calls={step.model_calls ?? []} /></Section> : null}
          {(step.tool_calls ?? []).length ? <Section title="Tool calls"><ToolCalls calls={step.tool_calls ?? []} /></Section> : null}
          {step.approval_id ? <Section title="Approval"><ApprovalDetail approvalId={step.approval_id} /></Section> : null}
          {step.output != null ? <Section title="Output"><JsonViewer value={step.output} defaultExpandedDepth={2} /></Section> : null}
        </div>
      ) : null}
    </details>
  );
}

/** The tool a tool step called, when its name is not the step's own id (`search` calling `search_knowledge`). */
function stepToolName(step: RunStep): string {
  if (step.type !== "tool") return "";
  const name = (step.tool_calls ?? [])[0]?.tool_name ?? "";
  return name && name !== step.step_id ? name : "";
}

/** A step kind with the glyph the canvas node uses, so kinds tell apart without reading. */
function KindBadge({ type }: { type: string }) {
  const known = (["llm", "agent", "tool", "branch", "approval", "end"] as const).includes(type as "llm");
  return (
    <Badge variant="neutral" className="cx-kindbadge">
      {known ? <Icon name={`node-${type}` as "node-llm"} aria-hidden="true" /> : null}
      {TYPE_LABEL[type] ?? type}
    </Badge>
  );
}

function TimelinePanel({ run, steps, loading, error, events }: { run: Run; steps: RunStep[]; loading: boolean; error: unknown; events: RunEvent[] }) {
  const items = useMemo<TimelineEvent[]>(() => {
    type Row = { at: number; seq: number; event: TimelineEvent };
    const rows: Row[] = [];
    for (const s of steps) {
      const status: StatusKey = stepStatusKey(s.status);
      rows.push({
        at: Date.parse(s.started_at ?? run.created_at),
        seq: 0,
        event: {
          id: `step:${s.id}`,
          time: s.started_at ? clockTime(s.started_at) : "pending",
          title: (
            <span className="cx-row">
              <KindBadge type={s.type} />
              <Mono>{s.step_id}</Mono>
              {stepToolName(s) ? <span className="au-muted cx-toolname">{stepToolName(s)}</span> : null}
            </span>
          ),
          body: (
            <span className="cx-row">
              <span className="au-muted">{[s.duration_ms != null ? duration(s.duration_ms) : s.status === "running" ? "running" : null, (s.attempt ?? 1) > 1 ? `attempt ${s.attempt}` : null].filter(Boolean).join(" · ")}</span>
              {(s.tool_calls ?? []).map((c) => (
                <QueryLogLink key={c.id} call={c} />
              ))}
            </span>
          ),
          status,
          detail: <StepDetail step={s} />,
        },
      });
    }
    const decidedIds = new Set(events.filter((e) => e.type === "approval.decided").map((e) => String(e.approval_id ?? "")));
    for (const e of events) {
      if (e.type === "guardrail.checked") {
        const blocked = e.tripwire === true || e.action === "block";
        rows.push({
          at: Date.parse(e.time),
          seq: e.seq,
          event: {
            id: `ev:${e.seq}`,
            time: clockTime(e.time),
            title: <span><Mono>{String(e.guardrail)}</Mono> <span className="au-muted">on {String(e.placement).replace("_", " ")}{e.tool ? ` (${String(e.tool)})` : ""}</span></span>,
            body: <span className="au-muted">{String(e.action)}{e.reason ? `: ${String(e.reason)}` : ""}</span>,
            status: blocked ? "failed" : "succeeded",
          },
        });
      } else if (e.type === "approval.requested" || e.type === "approval.decided") {
        rows.push({
          at: Date.parse(e.time),
          seq: e.seq,
          event: {
            id: `ev:${e.seq}`,
            time: clockTime(e.time),
            title: e.type === "approval.requested" ? "Approval requested" : `Approval ${String(e.status ?? e.decision ?? "decided")}`,
            body: <span className="au-muted">{e.approver ? `by ${String(e.approver)}` : e.title ? String(e.title) : ""}</span>,
            status: e.type === "approval.requested" ? (decidedIds.has(String(e.approval_id ?? "")) ? "succeeded" : "waiting") : String(e.status ?? e.decision) === "rejected" || String(e.decision) === "reject" ? "failed" : "succeeded",
          },
        });
      }
    }
    rows.sort((a, b) => a.at - b.at || a.seq - b.seq);
    return rows.map((r) => r.event);
  }, [steps, events, run.created_at]);

  if (loading) return <Skeleton variant="block" height={200} />;
  if (error) return <ErrorState error={error} title="Steps could not be loaded" />;
  if (!items.length) {
    return <EmptyState compact title={run.status === "queued" ? "Queued" : "No steps yet"} description={run.status === "queued" ? "The run starts as soon as a worker is free." : "Steps appear here as they start."} />;
  }
  return <Timeline events={items} aria-label="Run timeline" className="cx-timeline" />;
}

// ------------------------------------------------------------------------------------------------ logs

function LogsPanel({ run, active }: { run: Run; active: boolean }) {
  const live = ACTIVE_RUN_STATUSES.includes(run.status);
  const logs = useQuery({
    queryKey: qk.runLogs(run.id),
    queryFn: () => api.runs.logs(run.id, 2000),
    enabled: active,
    refetchInterval: live ? 2000 : false,
  });
  const box = useRef<HTMLPreElement>(null);
  const lines = logs.data?.lines ?? [];
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines.length]);
  if (logs.isError) return <ErrorState error={logs.error} onRetry={() => void logs.refetch()} title="Logs could not be loaded" />;
  if (logs.isPending) return <Skeleton variant="block" height={160} />;
  if (!lines.length) return <EmptyState compact title="No runner output yet" description="Output of the project's process appears here while it runs." />;
  return (
    <Panel fig="Fig. 4." title="Runner output" actions={<CopyButton text={lines.join("\n")} label="Copy logs" />} flush>
      {/* a scrollable log must be reachable by keyboard */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
      <pre ref={box} className="cx-log" tabIndex={0} aria-label="Runner output" aria-live="off">
        {lines.join("\n")}
      </pre>
    </Panel>
  );
}
