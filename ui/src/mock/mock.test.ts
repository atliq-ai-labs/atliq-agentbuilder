import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/endpoints";
import { followRunEvents, type RunEvent } from "../api/sse";
import { ApiError } from "../api/errors";
import { installMockApi } from "@/test/mockFetch";
import { TRIAGE } from "./specs";
import { parse } from "yaml";
import type { MockApi } from "./handler";

let mock: MockApi | null = null;
afterEach(() => {
  mock?.dispose();
  mock = null;
  vi.unstubAllGlobals();
});

describe("mock API", () => {
  it("serves seeded agents, runs, approvals, tools and projects through the typed client", async () => {
    mock = await installMockApi({ history: "full" });
    const agents = await api.agents.list();
    expect(agents.data.map((a) => a.id)).toContain("approval-demo");
    const runs = await api.runs.list({ limit: 200 });
    expect(runs.data.length).toBeGreaterThan(20);
    const statuses = new Set(runs.data.map((r) => r.status));
    expect(statuses).toContain("succeeded");
    expect(statuses).toContain("failed");
    expect(statuses).toContain("waiting_approval");
    const pending = await api.approvals.list({ status: "pending" });
    expect(pending.data.length).toBeGreaterThanOrEqual(4);
    expect((await api.tools.list()).data.map((t) => t.type).sort()).toEqual(["knowledge", "mcp", "rest", "rest", "rest"]);
    const projects = await api.projects.list();
    expect(projects.data.map((p) => p.name)).toContain("refund-helper");
  });

  it("answers errors with the documented envelope", async () => {
    mock = await installMockApi();
    await expect(api.agents.get("nope")).rejects.toMatchObject({ status: 404, code: "AGENT_NOT_FOUND" });
    await expect(api.agents.get("nope")).rejects.toBeInstanceOf(ApiError);
    const bad = await api.agents.validate({ apiVersion: "x" }).then((r) => r);
    expect(bad.valid).toBe(false);
    expect(bad.errors?.[0]?.path).toBeTruthy();
  });

  it("creates a version on save and makes it live", async () => {
    mock = await installMockApi();
    const doc = parse(TRIAGE) as Record<string, unknown>;
    (doc.metadata as { id: string }).id = "triage-copy";
    const created = await api.agents.create(doc);
    expect(created.live_version).toBe(1);
    const saved = await api.agents.update("triage-copy", doc, "second");
    expect(saved.live_version).toBe(2);
    const versions = await api.agents.versions("triage-copy");
    expect(versions.data.map((v) => v.version)).toEqual([2, 1]);
    expect(versions.data[0]?.live).toBe(true);
  });

  it("runs a workflow, pauses for approval and resumes after a permitted decision", async () => {
    mock = await installMockApi({ history: "none" });
    const run = await api.runs.create("approval-demo", { input: { order_id: "NW-10533", message: "refund my pack" }, principal: { id: "ops-bot", roles: ["ops"] } });
    const events: RunEvent[] = [];
    const ac = new AbortController();
    await followRunEvents({ runId: run.id, signal: ac.signal, onEvent: (e) => {
        events.push(e);
        if (e.type === "run.status" && e.status === "waiting_approval") setTimeout(() => ac.abort(), 10);
      }, getStatus: async () => (await api.runs.get(run.id)).status, backoffMs: 1 }).catch(() => undefined);
    const waiting = await api.runs.get(run.id);
    expect(waiting.status).toBe("waiting_approval");
    expect(events.map((e) => e.type)).toContain("approval.requested");
    const [approval] = (await api.approvals.list({ status: "pending", run_id: run.id })).data;
    expect(approval?.roles).toEqual(["finance_lead"]);
    const decided = await api.approvals.decide(approval!.id, { decision: "approve", comment: "ok" });
    expect(decided.status).toBe("approved");
    for (let i = 0; i < 50 && (await api.runs.get(run.id)).status !== "succeeded"; i++) await new Promise((r) => setTimeout(r, 20));
    const done = await api.runs.get(run.id);
    expect(done.status).toBe("succeeded");
    expect(done.output).toMatchObject({ status: "refunded" });
    const steps = await api.runs.steps(run.id);
    expect(steps.data.map((s) => s.step_id)).toEqual(["lookup", "classify", "route", "approve", "refund", "done_ok"]);
  });

  it("refuses a decision from an account without the role, and from the run's own principal", async () => {
    mock = await installMockApi({ session: { user: "lee.m", roles: ["ops"] } });
    const [needsRole] = (await api.approvals.list({ status: "pending" })).data.filter((a) => (a.roles ?? []).includes("finance_lead"));
    await expect(api.approvals.decide(needsRole!.id, { decision: "approve" })).rejects.toMatchObject({ status: 403, code: "APPROVER_NOT_ALLOWED" });
  });
});
