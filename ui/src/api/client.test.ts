import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./endpoints";
import { apiUrl, buildQuery, setUnauthorizedHandler } from "./client";
import { type ApiError, isApiError } from "./errors";
import { followRunEvents, parseFrame, readSseFrames, type RunEvent } from "./sse";

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  setUnauthorizedHandler(null);
});

describe("api client", () => {
  it("fills path parameters, drops empty query values and encodes what is left", () => {
    expect(apiUrl("GET /v1/agents/{agent_id}", { path: { agent_id: "a b/c" } })).toBe("/v1/agents/a%20b%2Fc");
    expect(buildQuery({ limit: 50, cursor: undefined, q: "", status: "failed,cancelled" })).toBe("?limit=50&status=failed%2Ccancelled");
  });

  it("sends JSON with the session cookie and parses lists", async () => {
    const fetchMock = vi.fn(async () => json(200, { data: [{ id: "a" }], next_cursor: null }));
    vi.stubGlobal("fetch", fetchMock);
    const page = await api.agents.list({ limit: 10 });
    expect(page.data).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/v1/agents?limit=10");
    expect(init.credentials).toBe("same-origin");
  });

  it("turns the error envelope into an ApiError with request id and 422 details", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(422, { error: { code: "VALIDATION_ERROR", message: "The document is not valid", request_id: "req_1", details: [{ path: "spec.workflow.steps[0].next", message: "unknown step 'x'" }] } })),
    );
    const error = await api.agents.validate({}).catch((e: unknown) => e);
    expect(isApiError(error)).toBe(true);
    const e = error as ApiError;
    expect(e.status).toBe(422);
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.requestId).toBe("req_1");
    expect(e.details).toEqual([{ path: "spec.workflow.steps[0].next", message: "unknown step 'x'" }]);
  });

  it("reports a network failure as a status 0 error and a 401 on /v1 through the unauthorized handler", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    const down = (await api.models().catch((e: unknown) => e)) as ApiError;
    expect(down.isNetwork).toBe(true);

    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    vi.stubGlobal("fetch", vi.fn(async () => json(401, { error: { code: "UNAUTHORIZED", message: "Sign in" } })));
    await api.models().catch(() => undefined);
    expect(handler).toHaveBeenCalledTimes(1);
    // a wrong password is not a signed-out session
    await api.login("admin", "nope").catch(() => undefined);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("creates runs with the idempotency header and returns the run whichever status answered", async () => {
    const fetchMock = vi.fn(async () => json(200, { id: "run_1", status: "waiting_approval" }));
    vi.stubGlobal("fetch", fetchMock);
    const run = await api.runs.create("approval-demo", { input: { a: 1 }, wait: 5 }, "key-1");
    expect(run.status).toBe("waiting_approval");
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-1");
    expect(JSON.parse(init.body as string)).toEqual({ input: { a: 1 }, wait: 5 });
  });

  it("uploads projects as multipart without setting the content type itself", async () => {
    const fetchMock = vi.fn(async () => json(202, { id: "p", name: "p", version: 1, status: "queued" }));
    vi.stubGlobal("fetch", fetchMock);
    await api.projects.upload(new File(["zip"], "p.zip"), "refund-helper");
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
    expect((init.body as FormData).get("name")).toBe("refund-helper");
  });

  it("passes the tool name in the body when testing an MCP server", async () => {
    const fetchMock = vi.fn(async () => json(200, { ok: true, result: 3, latency_ms: 4 }));
    vi.stubGlobal("fetch", fetchMock);
    await api.tools.test("ext", { a: 1, b: 2 }, "add");
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string)).toEqual({ args: { a: 1, b: 2 }, tool: "add" });
  });
});

describe("server-sent events", () => {
  it("parses frames: id, event and multi-line data, ignoring comments", () => {
    expect(parseFrame(": heartbeat")).toBeNull();
    expect(parseFrame("id: 4\nevent: step.started\ndata: {\"a\":1}")).toEqual({ id: "4", event: "step.started", data: '{"a":1}' });
    expect(parseFrame("data: a\ndata: b")?.data).toBe("a\nb");
  });

  it("splits a byte stream on blank lines even when a frame is cut in the middle", async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("id: 1\nevent: run.sta"));
        c.enqueue(enc.encode('tus\ndata: {"x":1}\r\n\r\nid: 2\ndata: {"x":2}\n\n'));
        c.close();
      },
    });
    const frames = [];
    for await (const f of readSseFrames(stream)) frames.push(f);
    expect(frames.map((f) => f.id)).toEqual(["1", "2"]);
    expect(frames[0]?.event).toBe("run.status");
  });

  function sse(events: object[]): Response {
    const body = events.map((e) => `id: ${(e as { seq: number }).seq}\nevent: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }
  const ev = (seq: number, type: string, extra: object = {}): RunEvent => ({ type, run_id: "run_1", seq, time: "2026-12-04T06:00:00Z", ...extra });

  it("reconnects with Last-Event-ID and never delivers an event twice", async () => {
    const calls: Array<Record<string, string>> = [];
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        calls.push(init.headers as Record<string, string>);
        n += 1;
        if (n === 1) return sse([ev(1, "run.status", { status: "running" }), ev(2, "step.started", { step_id: "a" })]);
        return sse([ev(2, "step.started", { step_id: "a" }), ev(3, "run.status", { status: "succeeded" })]);
      }),
    );
    const seen: number[] = [];
    let status = "running";
    await followRunEvents({ runId: "run_1", signal: new AbortController().signal, backoffMs: 1, maxBackoffMs: 2, getStatus: async () => status, onEvent: (e) => { seen.push(e.seq); if (e.type === "run.status") status = String(e.status); } });
    expect(seen).toEqual([1, 2, 3]);
    expect(calls[0]?.["Last-Event-ID"]).toBeUndefined();
    expect(calls[1]?.["Last-Event-ID"]).toBe("2");
  });

  it("pauses at waiting_approval and resumes with Last-Event-ID once the run is queued again", async () => {
    let n = 0;
    const headers: Array<Record<string, string>> = [];
    let status = "waiting_approval";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        headers.push(init.headers as Record<string, string>);
        n += 1;
        if (n === 1) return sse([ev(1, "run.status", { status: "waiting_approval" })]);
        return sse([ev(2, "run.status", { status: "succeeded" })]);
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const seen: string[] = [];
    const done = followRunEvents({ runId: "run_1", signal: new AbortController().signal, backoffMs: 1, getStatus: async () => status, onEvent: (e) => seen.push(String(e.status)) });
    await vi.advanceTimersByTimeAsync(10);
    status = "running";
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    expect(seen).toEqual(["waiting_approval", "succeeded"]);
    expect(headers[1]?.["Last-Event-ID"]).toBe("1");
  });
});
