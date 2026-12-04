import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { Banner, Button, FormField, Input, JsonViewer, Switch } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage } from "@/api/errors";
import { qk } from "@/api/queries";
import { followRunEvents, type FollowState, type RunEvent } from "@/api/sse";
import type { Run } from "@/api/types";
import { ApprovalDecision } from "@/components/ApprovalDecision";
import { Mono, RunStatusBadge, StepStatusBadge } from "@/components/common";
import { useAuth } from "@/app/auth";
import { sampleFromSchema } from "@/lib/sample";
import { duration } from "@/lib/format";
import { asRecord } from "@/spec/types";
import { emptyRunState, reduceRunEvents, statusesOf, type TestRunState } from "../runtest";
import { JsonField, TagInput } from "./forms";
import type { StatusKey } from "@atliq/ui";

export interface RunTestPanelProps {
  agentId: string;
  liveVersion: number;
  dirty: boolean;
  inputSchema: unknown;
  /** Asks to save first; calls `then` after a successful save. */
  onRequestSave: (then: () => void) => void;
  /** Reports node statuses and the executing node to the canvas. */
  onState: (statuses: Record<string, StatusKey>, executingId: string | null) => void;
  selectedId: string | null;
  onSelectStep: (id: string) => void;
  /** Starts a run as soon as the panel opens (from a deep link). */
  autoRun?: boolean;
}

const CONNECTION: Record<FollowState, string> = {
  connecting: "Connecting…",
  live: "Live",
  reconnecting: "Reconnecting…",
  waiting: "Waiting for a decision",
  closed: "Finished",
};

export function RunTestPanel({ agentId, liveVersion, dirty, inputSchema, onRequestSave, onState, selectedId, onSelectStep }: RunTestPanelProps) {
  const { user } = useAuth();
  const client = useQueryClient();
  const sample = useMemo(() => sampleFromSchema(inputSchema ?? { type: "object" }) ?? {}, [inputSchema]);
  const [input, setInput] = useState<unknown>(sample);
  const [inputKey, setInputKey] = useState(0);
  const [asPrincipal, setAsPrincipal] = useState(false);
  const [principalId, setPrincipalId] = useState("ops-bot");
  const [principalRoles, setPrincipalRoles] = useState<string[]>(["ops"]);
  const [run, setRun] = useState<Run | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [conn, setConn] = useState<FollowState>("closed");
  const [problem, setProblem] = useState<string | null>(null);
  const eventsRef = useRef<RunEvent[]>([]);

  const state: TestRunState = useMemo(() => (events.length ? reduceRunEvents(events) : emptyRunState()), [events]);

  useEffect(() => {
    onState(statusesOf(state), state.executingId);
  }, [state, onState]);
  useEffect(() => () => onState({}, null), [onState]);

  // follow the run's events
  useEffect(() => {
    if (!run) return undefined;
    const ac = new AbortController();
    eventsRef.current = [];
    setEvents([]);
    void followRunEvents({
      runId: run.id,
      signal: ac.signal,
      getStatus: async () => (await api.runs.get(run.id)).status,
      onState: setConn,
      onEvent: (event) => {
        eventsRef.current = [...eventsRef.current, event];
        setEvents(eventsRef.current);
        if (event.type === "run.status") void client.invalidateQueries({ queryKey: qk.run(run.id) });
      },
    });
    return () => ac.abort();
  }, [run?.id, client]); // eslint-disable-line react-hooks/exhaustive-deps

  const start = useMutation({
    mutationFn: () =>
      api.runs.create(agentId, {
        input,
        principal: asPrincipal && principalId.trim() ? { id: principalId.trim(), roles: principalRoles } : undefined,
        metadata: { source: "editor-test" },
      }),
    onSuccess: (created) => {
      setProblem(null);
      setRun(created);
      void client.invalidateQueries({ queryKey: ["runs"] });
    },
    onError: (e) => setProblem(errorMessage(e)),
  });

  const cancel = useMutation({
    mutationFn: () => api.runs.cancel((run as Run).id),
    onError: (e) => setProblem(errorMessage(e)),
  });

  const runNow = useCallback(() => start.mutate(), [start]);
  const onRun = () => {
    if (dirty) onRequestSave(() => runNow());
    else runNow();
  };

  const pending = useQuery({
    queryKey: ["approvals", { run: run?.id, status: "pending" }],
    enabled: !!run && state.status === "waiting_approval",
    queryFn: async () => (await api.approvals.list({ run_id: run?.id, status: "pending" })).data,
    refetchInterval: 2500,
  });

  const selectedStep = state.steps.find((s) => s.id === selectedId) ?? null;
  const active = state.status === "running" || state.status === "queued" || state.status === "waiting_approval" || (!!run && state.status === null);

  return (
    <div className="cx-runtest" data-testid="run-test-panel">
      <p className="cx-help">Runs the live version (v{liveVersion}) with the input below. The canvas shows each step as it runs.</p>
      {dirty ? (
        <Banner variant="note" title="Unsaved changes">
          The test runs the saved version, not what is on the canvas. Run test asks you to save and publish first.
        </Banner>
      ) : null}
      <JsonField key={inputKey} label="Sample input" value={input} onChange={(v) => setInput(v ?? {})} height={150} help="Generated from the input schema. Edit it freely." ariaLabel="Test run input" allowEmpty={false} />
      <div className="cx-row">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setInput(sample);
            setInputKey((k) => k + 1);
          }}
        >
          Regenerate sample
        </Button>
      </div>
      <Switch label="Run on behalf of a principal" checked={asPrincipal} onChange={(e) => setAsPrincipal(e.target.checked)} />
      {asPrincipal ? (
        <div className="cx-nested">
          <FormField label="Principal id" help="Policies with separation of duties compare approvers with this id.">
            <Input mono value={principalId} onChange={(e) => setPrincipalId(e.target.value)} />
          </FormField>
          <TagInput label="Roles" value={principalRoles} onChange={setPrincipalRoles} placeholder="ops" />
        </div>
      ) : (
        <p className="cx-help">Without a principal the run is made for {user?.user ?? "you"}.</p>
      )}
      <div className="cx-row">
        <Button variant="primary" onClick={onRun} loading={start.isPending} disabled={active && !!run && state.status !== "waiting_approval" ? true : false}>
          {run ? "Run test again" : "Run test"}
        </Button>
        {active && run ? (
          <Button variant="secondary" size="sm" onClick={() => cancel.mutate()} loading={cancel.isPending}>
            Cancel run
          </Button>
        ) : null}
      </div>
      {problem ? (
        <Banner variant="alert" title="The test run did not start" onDismiss={() => setProblem(null)}>
          {problem}
        </Banner>
      ) : null}

      {run ? (
        <section className="cx-runtest__run" aria-label="Test run" aria-live="polite">
          <header className="cx-runtest__head">
            <RunStatusBadge status={state.status ?? run.status} />
            <Link to={`/runs/${encodeURIComponent(run.id)}`} className="cx-mono cx-truncate" title="Open the run">
              {run.id}
            </Link>
            <span className="cx-grow" />
            <span className="au-muted cx-count">{CONNECTION[conn]}</span>
          </header>
          {state.error ? (
            <Banner variant="alert" title={state.error.code ?? "The run failed"}>
              {state.error.message}
            </Banner>
          ) : null}
          {state.notes.map((n) => (
            <Banner key={n.seq} variant={n.blocked || n.kind === "budget" ? "hatch" : "note"}>
              {n.text}
            </Banner>
          ))}
          <ol className="cx-runtest__steps">
            {state.steps.map((s) => (
              <li key={s.id}>
                <button type="button" className={s.id === selectedId ? "cx-runstep is-selected" : "cx-runstep"} onClick={() => onSelectStep(s.id)} aria-pressed={s.id === selectedId}>
                  <Mono>{s.id}</Mono>
                  <span className="au-muted">{s.type}</span>
                  <span className="cx-grow" />
                  {s.startedAt && s.finishedAt ? <span className="au-muted cx-count">{duration(Date.parse(s.finishedAt) - Date.parse(s.startedAt))}</span> : null}
                  <StepStatusBadge status={s.status} />
                </button>
              </li>
            ))}
            {state.steps.length === 0 ? <li className="cx-help">Waiting for the first step…</li> : null}
          </ol>
          {selectedStep && selectedStep.status === "succeeded" ? (
            <div className="cx-runtest__out">
              <h4 className="cx-subhead">Output of {selectedStep.id}</h4>
              <JsonViewer value={selectedStep.output ?? null} defaultExpandedDepth={2} />
            </div>
          ) : null}
          {state.status === "waiting_approval"
            ? (pending.data ?? []).map((a) => (
                <article key={a.id} className="cx-approvalcard" aria-label="Approval requested">
                  <h4 className="cx-subhead">Approval requested</h4>
                  <p className="cx-approvalcard__title">{a.title}</p>
                  {a.summary ? <p className="cx-help">{a.summary}</p> : null}
                  <JsonViewer value={a.payload ?? {}} defaultExpandedDepth={2} />
                  <ApprovalDecision approval={a} compact onDecided={() => void pending.refetch()} />
                </article>
              ))
            : null}
          {state.status === "succeeded" ? (
            <div className="cx-runtest__out">
              <h4 className="cx-subhead">Run output</h4>
              <JsonViewer value={state.output ?? run.output ?? null} defaultExpandedDepth={2} />
            </div>
          ) : null}
          {asRecord(run.input) ? null : null}
        </section>
      ) : null}
    </div>
  );
}
