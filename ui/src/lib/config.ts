/**
 * Page configuration injected by the backend into `index.html` (`window.__ATLIQ__`), so one build serves the
 * console at `/` (standalone) and at `/builder` (behind the platform gateway). Everything is empty by default.
 */
export interface AtliqConfig {
  /** Where the console is mounted: "" or "/builder". */
  basePath: string;
  /** The platform home; non-empty switches on the product switcher and the cross-product links. */
  platformUrl: string;
  /** Where an anonymous browser signs in when the platform owns the sign-in. */
  platformLoginUrl: string;
  /** Enterprise RAG below the platform origin ("/rag"), empty standalone. */
  ragUrl: string;
  /** Enterprise RAG as the service sees it (the `base_url` of a knowledge tool). */
  ragInternalUrl: string;
}

declare global {
  interface Window {
    __ATLIQ__?: Partial<AtliqConfig>;
  }
}

/** "", "/" and "builder/" become "" and "/builder"; anything that is not a plain path is ignored. */
export function normalizeBase(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const value = raw.trim();
  if (value === "" || value === "/" || value.startsWith("//")) return "";
  const path = "/" + value.replace(/^\/+|\/+$/g, "");
  return /^\/[\w.~-]+(\/[\w.~-]+)*$/.test(path) ? path : "";
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Read on every call, so tests can set `window.__ATLIQ__` and reset it. */
export function getConfig(): AtliqConfig {
  const raw = typeof window === "undefined" ? undefined : window.__ATLIQ__;
  return {
    basePath: normalizeBase(raw?.basePath),
    platformUrl: text(raw?.platformUrl),
    platformLoginUrl: text(raw?.platformLoginUrl),
    ragUrl: text(raw?.ragUrl).replace(/\/+$/, ""),
    ragInternalUrl: text(raw?.ragInternalUrl).replace(/\/+$/, ""),
  };
}

export function basePath(): string {
  return getConfig().basePath;
}

/** An absolute path of this console as the browser sees it: `/runs` becomes `/builder/runs`. */
export function withBase(path: string): string {
  const base = basePath();
  return path === "/" ? `${base}/` : `${base}${path}`;
}

/** The path below the base (`/builder/runs/run_1` becomes `/runs/run_1`). */
export function stripBase(pathname: string): string {
  const base = basePath();
  if (base && (pathname === base || pathname.startsWith(`${base}/`))) return pathname.slice(base.length) || "/";
  return pathname;
}

export function platformActive(): boolean {
  return getConfig().platformUrl !== "";
}

/** Link to a page below the platform origin: `/builder/` or `/rag/ui/pipelines` (with `PLATFORM_URL=/`). */
export function platformLink(path: string): string {
  const root = getConfig().platformUrl.replace(/\/+$/, "");
  return `${root}${path}`;
}

/** The platform sign-in for a page of this console: `<login url>?next=<prefixed path>`. */
export function platformLoginHref(pathAndSearch: string): string {
  const { platformLoginUrl } = getConfig();
  const next = pathAndSearch.startsWith("/") && !pathAndSearch.startsWith("//") ? pathAndSearch : "/";
  const sep = platformLoginUrl.includes("?") ? "&" : "?";
  return `${platformLoginUrl}${sep}next=${encodeURIComponent(next)}`;
}

/** True when the platform owns the sign-in (a login URL is configured). */
export function platformOwnsSignIn(): boolean {
  return getConfig().platformLoginUrl !== "";
}
