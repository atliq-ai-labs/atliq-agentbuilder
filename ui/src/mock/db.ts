import type { Agent, AgentVersion, Approval, BudgetWindow, ModelInfo, ProjectVersion, Run, RunStep, SecretInfo, Tool } from "../api/types";
import type { RunEvent } from "../api/sse";
import { createIdFactory, createRng } from "./ids";

export interface MockSession {
  user: string;
  roles: string[];
}

export interface MockOptions {
  /** Seed of the random generator (ids, sample data). Default: a fixed seed, so runs are repeatable. */
  seed?: number;
  /** Multiplier of the scripted step delays; 0 makes runs finish at once. Default 1. */
  speed?: number;
  /** The signed-in account for requests without a cookie (tests). Default: the demo account. */
  session?: MockSession | null;
  /** Reject requests without a valid session cookie (the dev server). Default false. */
  requireAuth?: boolean;
  /** How much history to seed. Default "full". */
  history?: "none" | "small" | "full";
  /** Extra agents to add on top of the seed, to stress long lists. */
  bulkAgents?: number;
  /** The console account's credentials. */
  credentials?: { user: string; password: string };
  now?: () => number;
}

export interface AgentRow {
  id: string;
  name: string;
  description: string | null;
  source: "spec" | "project";
  project_id: string | null;
  live_version: number;
  versions: AgentVersion[];
  created_at: string;
  updated_at: string;
  deleted: boolean;
}

export interface RunRow extends Run {
  /** Where an approval-paused run continues. */
  cont?: { stepId: string; outputs: Record<string, unknown>; iteration: number } | null;
  cancel_requested?: boolean;
  idempotency_key?: string | null;
}

export interface ApprovalRow extends Approval {
  step_row_id?: string;
}

export interface ProjectRow {
  id: string;
  name: string;
  description: string | null;
  live_version: number | null;
  created_at: string;
  updated_at: string;
  deleted: boolean;
  versions: ProjectVersion[];
}

export class MockDb {
  readonly rng: () => number;
  readonly newId: (prefix: string, at?: number) => string;
  readonly options: Required<Pick<MockOptions, "speed" | "requireAuth" | "history" | "bulkAgents">> & MockOptions;
  readonly sessions = new Set<string>();
  readonly credentials: { user: string; password: string };
  defaultSession: MockSession | null;

  agents = new Map<string, AgentRow>();
  tools = new Map<string, Tool>();
  secrets = new Map<string, { info: SecretInfo; value: string }>();
  runs = new Map<string, RunRow>();
  runOrder: string[] = [];
  steps = new Map<string, RunStep[]>();
  events = new Map<string, RunEvent[]>();
  approvals = new Map<string, ApprovalRow>();
  approvalOrder: string[] = [];
  projects = new Map<string, ProjectRow>();
  conversations = new Map<string, { id: string; agent_id: string; created_at: string; messages: unknown[] }>();
  idempotency = new Map<string, string>();
  logs = new Map<string, string[]>();
  models: ModelInfo[] = [];
  budgets: BudgetWindow[] = [];

  private listeners = new Map<string, Set<() => void>>();
  private clock: () => number;
  private timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(options: MockOptions = {}) {
    this.options = { speed: 1, requireAuth: false, history: "full", bulkAgents: 0, ...options };
    this.rng = createRng(options.seed ?? 20260301);
    this.newId = createIdFactory(this.rng);
    this.clock = options.now ?? (() => Date.now());
    this.credentials = options.credentials ?? { user: "admin", password: "admin" };
    this.defaultSession = options.session === undefined ? { user: this.credentials.user, roles: ["ops", "finance_lead"] } : options.session;
  }

  now(): number {
    return this.clock();
  }

  iso(at: number = this.now()): string {
    return new Date(at).toISOString().replace(/\.(\d{3})Z$/, ".$1Z");
  }

  // ------------------------------------------------------------------------------------------- events

  /** Appends an event of a run and wakes the streams that follow it. */
  emit(runId: string, type: string, data: Record<string, unknown>, at: number = this.now()): RunEvent {
    const list = this.events.get(runId) ?? [];
    const event: RunEvent = { type, run_id: runId, seq: list.length + 1, time: this.iso(at), ...data };
    list.push(event);
    this.events.set(runId, list);
    this.notify(runId);
    return event;
  }

  subscribe(runId: string, listener: () => void): () => void {
    const set = this.listeners.get(runId) ?? new Set();
    set.add(listener);
    this.listeners.set(runId, set);
    return () => {
      set.delete(listener);
    };
  }

  notify(runId: string): void {
    for (const l of [...(this.listeners.get(runId) ?? [])]) l();
  }

  /** Waits (scaled by `speed`) unless the run is replayed in virtual time. */
  sleep(ms: number): Promise<void> {
    const scaled = ms * this.options.speed;
    if (scaled <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        resolve();
      }, scaled);
      this.timers.add(timer);
    });
  }

  dispose(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  // ------------------------------------------------------------------------------------------- lookups

  liveAgents(): AgentRow[] {
    return [...this.agents.values()].filter((a) => !a.deleted);
  }

  agentRecord(row: AgentRow, withDefinition: boolean): Agent {
    const lastId = this.runOrder.find((id) => this.runs.get(id)?.agent_id === row.id);
    const last = lastId ? this.runs.get(lastId) : undefined;
    const live = row.versions.find((v) => v.version === row.live_version);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      live_version: row.live_version,
      source: row.source,
      project_id: row.project_id,
      ...(withDefinition ? { definition: live?.definition ?? null } : {}),
      last_run_status: last?.status ?? null,
      last_run_id: last?.id ?? null,
      last_run_at: last?.created_at ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  toolNames(): string[] {
    return [...this.tools.keys()];
  }
}

export function paginate<T>(items: T[], limit: number, cursor: string | null | undefined): { data: T[]; next_cursor: string | null } {
  let offset = 0;
  if (cursor) {
    const n = Number(decodeCursor(cursor));
    if (Number.isFinite(n) && n >= 0) offset = n;
  }
  const data = items.slice(offset, offset + limit);
  const next = offset + limit < items.length ? btoa(String(offset + limit)) : null;
  return { data, next_cursor: next };
}

function decodeCursor(text: string): string {
  try {
    return atob(text);
  } catch {
    return "";
  }
}
