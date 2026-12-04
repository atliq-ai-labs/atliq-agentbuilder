import { keepPreviousData, useInfiniteQuery, useQuery, type QueryClient } from "@tanstack/react-query";
import { api } from "./endpoints";
import { ACTIVE_RUN_STATUSES, type Agent, type Approval, type Run } from "./types";

export const qk = {
  me: ["me"] as const,
  version: ["version"] as const,
  agents: ["agents"] as const,
  agent: (id: string) => ["agent", id] as const,
  agentVersions: (id: string) => ["agent", id, "versions"] as const,
  runs: (filters: object) => ["runs", filters] as const,
  run: (id: string) => ["run", id] as const,
  runSteps: (id: string) => ["run", id, "steps"] as const,
  runLogs: (id: string) => ["run", id, "logs"] as const,
  approvals: (filters: object) => ["approvals", filters] as const,
  approval: (id: string) => ["approval", id] as const,
  pendingApprovals: ["approvals", "pending"] as const,
  tools: ["tools"] as const,
  secrets: ["secrets"] as const,
  projects: ["projects"] as const,
  project: (id: string) => ["project", id] as const,
  projectVersion: (id: string, version: number) => ["project", id, "version", version] as const,
  models: ["models"] as const,
  budgets: ["budgets"] as const,
};

export function useVersionInfo() {
  return useQuery({ queryKey: qk.version, queryFn: () => api.version(), staleTime: 5 * 60_000 });
}

/** Every agent (the service caps a page at 200). */
export function useAgents() {
  return useQuery({
    queryKey: qk.agents,
    queryFn: async () => {
      const out: Agent[] = [];
      let cursor: string | null | undefined;
      for (let i = 0; i < 10; i++) {
        const page = await api.agents.list({ limit: 200, cursor });
        out.push(...page.data);
        cursor = page.next_cursor;
        if (!cursor) break;
      }
      return out;
    },
    staleTime: 10_000,
  });
}

export function useAgent(id: string | undefined) {
  return useQuery({ queryKey: qk.agent(id ?? ""), queryFn: () => api.agents.get(id as string), enabled: !!id, staleTime: 5_000 });
}

export function useAgentVersions(id: string | undefined, enabled = true) {
  return useQuery({ queryKey: qk.agentVersions(id ?? ""), queryFn: () => api.agents.versions(id as string), enabled: !!id && enabled });
}

export interface RunFilters {
  agent?: string;
  status?: string;
  q?: string;
  since?: string;
}

export function useRunsInfinite(filters: RunFilters) {
  return useInfiniteQuery({
    queryKey: qk.runs(filters),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.runs.list({ limit: 50, cursor: pageParam, agent_id: filters.agent || undefined, status: filters.status || undefined, q: filters.q || undefined, created_after: filters.since || undefined }, signal),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
    refetchInterval: (query) => {
      const runs = query.state.data?.pages.flatMap((p) => p.data) ?? [];
      return runs.some((r) => ACTIVE_RUN_STATUSES.includes(r.status)) ? 3000 : false;
    },
  });
}

export function useRun(id: string | undefined) {
  return useQuery({
    queryKey: qk.run(id ?? ""),
    queryFn: ({ signal }) => api.runs.get(id as string, signal),
    enabled: !!id,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status && ACTIVE_RUN_STATUSES.includes(status) ? 2500 : false;
    },
  });
}

export function useRunSteps(id: string | undefined, live: boolean) {
  return useQuery({
    queryKey: qk.runSteps(id ?? ""),
    queryFn: () => api.runs.steps(id as string),
    enabled: !!id,
    refetchInterval: live ? 2500 : false,
  });
}

export function usePendingApprovals() {
  return useQuery({
    queryKey: qk.pendingApprovals,
    queryFn: async () => (await api.approvals.list({ status: "pending", limit: 200 })).data,
    refetchInterval: 8000,
    staleTime: 3000,
  });
}

export interface ApprovalFilters {
  status?: string;
  agent?: string;
}

export function useApprovals(filters: ApprovalFilters) {
  return useQuery({
    queryKey: qk.approvals(filters),
    queryFn: async () => (await api.approvals.list({ status: filters.status || undefined, agent_id: filters.agent || undefined, limit: 200 })).data,
    placeholderData: keepPreviousData,
    refetchInterval: filters.status === "pending" ? 8000 : false,
  });
}

export function useTools() {
  return useQuery({ queryKey: qk.tools, queryFn: async () => (await api.tools.list({ limit: 200 })).data, staleTime: 10_000 });
}

export function useSecrets() {
  return useQuery({ queryKey: qk.secrets, queryFn: async () => (await api.secrets.list()).data });
}

export function useProjects() {
  return useQuery({
    queryKey: qk.projects,
    queryFn: async () => (await api.projects.list({ limit: 200 })).data,
    refetchInterval: (query) => ((query.state.data ?? []).some((p) => p.build_status === "queued" || p.build_status === "building") ? 1500 : false),
  });
}

export function useProject(id: string | undefined) {
  return useQuery({
    queryKey: qk.project(id ?? ""),
    queryFn: () => api.projects.get(id as string),
    enabled: !!id,
    refetchInterval: (query) => {
      const s = query.state.data?.build_status;
      return s === "queued" || s === "building" ? 1500 : false;
    },
  });
}

export function useProjectVersion(id: string | undefined, version: number | undefined, poll: boolean) {
  return useQuery({
    queryKey: qk.projectVersion(id ?? "", version ?? 0),
    queryFn: () => api.projects.version(id as string, version as number),
    enabled: !!id && !!version,
    refetchInterval: poll ? 1000 : false,
  });
}

export function useModels() {
  return useQuery({ queryKey: qk.models, queryFn: async () => (await api.models()).data });
}

export function useBudgets() {
  return useQuery({ queryKey: qk.budgets, queryFn: async () => (await api.budgets()).data });
}

/** Updates a run in every cached list and detail query (after a cancel, for example). */
export function patchRunInCache(client: QueryClient, run: Run): void {
  client.setQueryData(qk.run(run.id), run);
  client.invalidateQueries({ queryKey: ["runs"] });
}

export function patchApprovalInCache(client: QueryClient, approval: Approval): void {
  client.setQueryData(qk.approval(approval.id), approval);
  client.invalidateQueries({ queryKey: ["approvals"] });
}
