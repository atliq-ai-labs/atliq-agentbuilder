import { useQuery } from "@tanstack/react-query";
import { getConfig } from "@/lib/config";
import { CSRF_HEADER } from "./client";

/** A pipeline (a "collection" in the Enterprise RAG API) as the Tools page offers it. */
export interface RagPipeline {
  name: string;
  description: string | null;
  documents: number | null;
}

const MAX_PAGES = 5;

/**
 * Lists the pipelines of Enterprise RAG: `GET <ragUrl>/v1/collections`, same origin, with the session cookie of the
 * platform. Rejects when the service is not there (standalone, 401, 404, network): the form then falls back to
 * free-text fields.
 */
export async function fetchPipelines(ragUrl: string, signal?: AbortSignal): Promise<RagPipeline[]> {
  const out: RagPipeline[] = [];
  let cursor = "";
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = `${ragUrl}/v1/collections${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`;
    const response = await fetch(url, { headers: { Accept: "application/json", ...CSRF_HEADER }, credentials: "same-origin", signal });
    if (!response.ok) throw new Error(`Enterprise RAG answered ${response.status}`);
    const body = (await response.json()) as unknown;
    const rows = Array.isArray(body) ? body : ((body as { data?: unknown }).data ?? []);
    if (!Array.isArray(rows)) throw new Error("Unexpected answer from Enterprise RAG");
    for (const row of rows as Record<string, unknown>[]) {
      if (typeof row.name !== "string") continue;
      out.push({ name: row.name, description: typeof row.description === "string" ? row.description : null, documents: typeof row.documents === "number" ? row.documents : null });
    }
    const next = Array.isArray(body) ? null : (body as { next_cursor?: unknown }).next_cursor;
    if (typeof next !== "string" || !next) break;
    cursor = next;
  }
  return out;
}

/** The pipelines of Enterprise RAG; disabled (no request) when the platform is not configured. */
export function useRagPipelines() {
  const { ragUrl } = getConfig();
  return useQuery({
    queryKey: ["rag", "pipelines", ragUrl],
    queryFn: ({ signal }) => fetchPipelines(ragUrl, signal),
    enabled: ragUrl !== "",
    retry: false,
    staleTime: 30_000,
  });
}

/** Where to look at what an agent asked a pipeline: the query log of Enterprise RAG, filtered. */
export function queryLogUrl(ragUrl: string, collection: string, query: string): string {
  const params = new URLSearchParams();
  if (collection) params.set("pipeline", collection);
  if (query) params.set("q", query);
  const qs = params.toString();
  return `${ragUrl}/ui/queries${qs ? `?${qs}` : ""}`;
}

/** A tool name that passes the registry's name pattern, derived from a pipeline name. */
export function suggestToolName(collection: string): string {
  const base = collection.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^[^A-Za-z]+/, "");
  return base ? `search_${base}`.slice(0, 64) : "";
}

/** A secret name (letters, digits, underscore) for the API key of a pipeline. */
export function suggestSecretName(collection: string): string {
  const base = collection.replace(/[^A-Za-z0-9_]/g, "_").replace(/^[0-9]+/, "");
  return base ? `rag_${base}_key`.slice(0, 64) : "rag_key";
}

/**
 * The secret a knowledge tool for `collection` should start with: the suggested name when it exists, else the common
 * `rag_key`, else the only secret there is. Empty when none fits (the form then offers to create one).
 */
export function defaultSecretName(collection: string, secretNames: string[]): string {
  const suggested = collection ? suggestSecretName(collection) : "";
  if (suggested && secretNames.includes(suggested)) return suggested;
  if (secretNames.includes("rag_key")) return "rag_key";
  return secretNames.length === 1 ? (secretNames[0] ?? "") : "";
}
