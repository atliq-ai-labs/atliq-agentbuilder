import { basePath } from "@/lib/config";
import { ApiError, errorFromResponse } from "./errors";
import type { Routes } from "./schema";

type RouteKey = keyof Routes;
type Field<K extends RouteKey, F extends string> = Routes[K] extends { [P in F]: infer V } ? V : never;

type PathOpt<K extends RouteKey> = Routes[K] extends { path: infer P } ? { path: P } : { path?: undefined };
type QueryOpt<K extends RouteKey> = Routes[K] extends { query?: infer Q } ? { query?: Q } : { query?: undefined };
type BodyOpt<K extends RouteKey> = Routes[K] extends { body: infer B } ? { body: B } : { body?: undefined };
type HeaderOpt<K extends RouteKey> = Routes[K] extends { headers?: infer H } ? { headers?: H } : { headers?: undefined };

/** Options of one call, derived from the generated route table. */
export type CallOptions<K extends RouteKey> = PathOpt<K> & QueryOpt<K> & BodyOpt<K> & HeaderOpt<K> & { signal?: AbortSignal; raw?: boolean };

export type ResponseOf<K extends RouteKey> = Field<K, "response">;

let apiBase: string | null = null;
let onUnauthorized: (() => void) | null = null;

/** Sets a base URL for API calls (empty means same origin). Without it calls go below the base path the backend
 * injected into the page ("" standalone, "/builder" behind the platform gateway). Used by tests. */
export function setApiBase(base: string | null): void {
  apiBase = base === null ? null : base.replace(/\/$/, "");
}

function currentBase(): string {
  return apiBase ?? basePath();
}

/** Proof of origin for state-changing calls: the server requires it when the browser authenticates with the platform cookie. */
export const CSRF_HEADER = { "X-Requested-By": "atliq-console" } as const;

/** Registers the handler that runs when any call (except login) answers 401. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

function splitKey(key: string): { method: string; template: string } {
  const space = key.indexOf(" ");
  return { method: key.slice(0, space), template: key.slice(space + 1) };
}

function fillPath(template: string, params: Record<string, string | number> | undefined): string {
  return template.replace(/\{(\w+)\}/g, (_m, name: string) => {
    const value = params?.[name];
    if (value === undefined) throw new Error(`Missing path parameter '${name}' for ${template}`);
    return encodeURIComponent(String(value));
  });
}

export function buildQuery(query: Record<string, unknown> | undefined): string {
  if (!query) return "";
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === "") continue;
    usp.set(k, String(v));
  }
  const s = usp.toString();
  return s ? `?${s}` : "";
}

export function apiUrl<K extends RouteKey>(key: K, options?: Pick<CallOptions<K>, "path" | "query">): string {
  const { template } = splitKey(key);
  const opts = (options ?? {}) as { path?: Record<string, string | number>; query?: Record<string, unknown> };
  return `${currentBase()}${fillPath(template, opts.path)}${buildQuery(opts.query)}`;
}

async function send(key: string, options: Record<string, unknown>): Promise<Response> {
  const { method } = splitKey(key);
  const url = apiUrl(key as RouteKey, options as never);
  const headers: Record<string, string> = { Accept: "application/json", ...CSRF_HEADER, ...((options.headers as Record<string, string> | undefined) ?? {}) };
  let body: BodyInit | undefined;
  if (options.body instanceof FormData) {
    body = options.body;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(url, { method, headers, body, credentials: "same-origin", signal: options.signal as AbortSignal | undefined });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, "NETWORK_ERROR", "Could not reach the server. Check your connection and try again.");
  }
  if (!response.ok) {
    const error = await errorFromResponse(response);
    if (response.status === 401 && key !== "POST /auth/login") onUnauthorized?.();
    throw error;
  }
  return response;
}

/** Calls an endpoint of the generated route table and returns the parsed JSON (or void, or a Blob when `raw`). */
export async function call<K extends RouteKey>(key: K, options?: CallOptions<K>): Promise<ResponseOf<K>> {
  const response = await send(key, (options ?? {}) as Record<string, unknown>);
  if (response.status === 204) return undefined as ResponseOf<K>;
  if ((options as { raw?: boolean } | undefined)?.raw) return (await response.blob()) as ResponseOf<K>;
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as ResponseOf<K>;
}

/** Same as `call`, but returns the response with its status (for 200 versus 202 on run creation). */
export async function callWithStatus<K extends RouteKey>(key: K, options?: CallOptions<K>): Promise<{ status: number; data: ResponseOf<K> }> {
  const response = await send(key, (options ?? {}) as Record<string, unknown>);
  const text = await response.text();
  return { status: response.status, data: (text ? JSON.parse(text) : undefined) as ResponseOf<K> };
}

/** Downloads a binary response (the export zip) with its suggested file name. */
export async function callBlob<K extends RouteKey>(key: K, options?: CallOptions<K>): Promise<{ blob: Blob; filename: string | null }> {
  const response = await send(key, { ...(options ?? {}), headers: { Accept: "application/zip, application/json", ...((options as { headers?: object } | undefined)?.headers ?? {}) } });
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
  return { blob: await response.blob(), filename: match?.[1] ? decodeURIComponent(match[1]) : null };
}

/** Opens a raw streaming response (server-sent events). The caller reads `response.body`. */
export async function openStream(path: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${currentBase()}${path}`, { headers: { Accept: "text/event-stream", ...headers }, credentials: "same-origin", signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, "NETWORK_ERROR", "The connection was lost.");
  }
  if (!response.ok) {
    const error = await errorFromResponse(response);
    if (response.status === 401) onUnauthorized?.();
    throw error;
  }
  return response;
}
