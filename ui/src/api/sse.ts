import { openStream } from "./client";
import { isApiError } from "./errors";

/** One event of a run, as sent by `GET /v1/runs/{id}/events`: `{type, run_id, seq, time, ...fields}`. */
export interface RunEvent {
  type: string;
  run_id: string;
  seq: number;
  time: string;
  [field: string]: unknown;
}

export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
  retry?: number;
}

/** Splits a byte stream into server-sent-event frames (comments and heartbeats are dropped). */
export async function* readSseFrames(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: !done });
      if (done) buffer += decoder.decode();
      buffer = buffer.replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const frame = parseFrame(raw);
        if (frame) yield frame;
        boundary = buffer.indexOf("\n\n");
      }
      if (done) {
        const frame = parseFrame(buffer);
        if (frame) yield frame;
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function parseFrame(raw: string): SseFrame | null {
  const frame: SseFrame = { data: "" };
  const data: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "id") frame.id = value;
    else if (field === "event") frame.event = value;
    else if (field === "retry") frame.retry = Number(value);
  }
  if (!data.length) return null;
  frame.data = data.join("\n");
  return frame;
}

export type FollowState = "connecting" | "live" | "reconnecting" | "waiting" | "closed";

export interface FollowOptions {
  runId: string;
  signal: AbortSignal;
  onEvent: (event: RunEvent) => void;
  onState?: (state: FollowState) => void;
  /** First sequence number to skip (events with a lower or equal seq are not delivered). */
  afterSeq?: number;
  /** Used while the run waits for an approval: the stream is polled until the status changes. */
  getStatus: () => Promise<string>;
  /** Backoff base in milliseconds (tests pass a small value). */
  backoffMs?: number;
  maxBackoffMs?: number;
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      signal.removeEventListener("abort", done);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Follows a run's events with `fetch`: replays what was stored, streams the rest, reconnects with backoff and
 * `Last-Event-ID` when the connection drops, and keeps going across an approval pause (the server ends the stream
 * on `waiting_approval`; this resumes it once the run is queued again).
 */
export async function followRunEvents(options: FollowOptions): Promise<void> {
  const { runId, signal, onEvent, onState, getStatus } = options;
  const base = options.backoffMs ?? 500;
  const max = options.maxBackoffMs ?? 8000;
  let lastSeq = options.afterSeq ?? 0;
  let attempt = 0;
  let lastStatus: string | null = null;

  while (!signal.aborted) {
    onState?.(attempt === 0 ? "connecting" : "reconnecting");
    let ended = false;
    try {
      const headers: Record<string, string> = lastSeq > 0 ? { "Last-Event-ID": String(lastSeq) } : {};
      const response = await openStream(`/v1/runs/${encodeURIComponent(runId)}/events`, headers, signal);
      if (!response.body) throw new Error("The response has no body");
      onState?.("live");
      attempt = 0;
      for await (const frame of readSseFrames(response.body)) {
        let event: RunEvent;
        try {
          event = JSON.parse(frame.data) as RunEvent;
        } catch {
          continue;
        }
        if (typeof event.seq === "number") {
          if (event.seq <= lastSeq) continue;
          lastSeq = event.seq;
        }
        if (event.type === "run.status" && typeof event.status === "string") lastStatus = event.status;
        onEvent(event);
      }
      ended = true;
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
      if (isApiError(error) && (error.status === 404 || error.status === 401 || error.status === 403)) {
        onState?.("closed");
        return;
      }
    }
    if (signal.aborted) return;

    if (ended && lastStatus && TERMINAL.has(lastStatus)) {
      onState?.("closed");
      return;
    }
    if (ended && lastStatus === "waiting_approval") {
      onState?.("waiting");
      // Poll the run until it leaves the waiting state, then reconnect to follow the rest.
      for (;;) {
        await sleep(1500, signal);
        if (signal.aborted) return;
        try {
          const status = await getStatus();
          if (TERMINAL.has(status)) {
            attempt = 0;
            lastStatus = null;
            break;
          }
          if (status !== "waiting_approval") {
            lastStatus = null;
            attempt = 0;
            break;
          }
        } catch {
          /* keep polling */
        }
      }
      continue;
    }
    // Dropped (or ended without a final status): check whether the run is over, else back off and resume.
    try {
      if (TERMINAL.has(await getStatus())) {
        onState?.("closed");
        return;
      }
    } catch {
      /* the server may be restarting: fall through to the backoff */
    }
    if (signal.aborted) return;
    attempt += 1;
    const delay = Math.min(max, base * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5);
    await sleep(delay, signal);
  }
}
