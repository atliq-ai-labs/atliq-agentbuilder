/** Display helpers: times, durations, money, numbers, ids. All pure so they are easy to test. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function parseTime(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const t = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/** "just now", "4m ago", "3h ago", "2d ago", then a date. Future times read "in 5m". */
export function relativeTime(value: string | number | Date | null | undefined, now: number = Date.now()): string {
  const t = parseTime(value);
  if (t === null) return "never";
  const diff = now - t;
  const abs = Math.abs(diff);
  const future = diff < 0;
  let text: string;
  if (abs < 45_000) return future ? "in a moment" : "just now";
  if (abs < HOUR) text = `${Math.max(1, Math.round(abs / MINUTE))}m`;
  else if (abs < DAY) text = `${Math.round(abs / HOUR)}h`;
  else if (abs < 30 * DAY) text = `${Math.round(abs / DAY)}d`;
  else return shortDate(t);
  return future ? `in ${text}` : `${text} ago`;
}

/** Age as used in lists: "4m", "3h", "2d" (no suffix words). */
export function ageShort(value: string | number | Date | null | undefined, now: number = Date.now()): string {
  const t = parseTime(value);
  if (t === null) return "";
  const abs = Math.max(0, now - t);
  if (abs < MINUTE) return "<1m";
  if (abs < HOUR) return `${Math.round(abs / MINUTE)}m`;
  if (abs < DAY) return `${Math.round(abs / HOUR)}h`;
  return `${Math.round(abs / DAY)}d`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function shortDate(value: string | number | Date): string {
  const t = parseTime(value);
  if (t === null) return "";
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** "2026-03-14 09:21:05 UTC": exact, for tooltips and detail views. */
export function fullTime(value: string | number | Date | null | undefined): string {
  const t = parseTime(value);
  if (t === null) return "";
  return new Date(t).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

/** "09:21:05" in UTC. */
export function clockTime(value: string | number | Date | null | undefined): string {
  const t = parseTime(value);
  if (t === null) return "";
  return new Date(t).toISOString().slice(11, 19);
}

/** 840 ms -> "840 ms", 1830 -> "1.8 s", 74_000 -> "1m 14s". */
export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < MINUTE) return `${Math.round(ms / 1000)} s`;
  if (ms < HOUR) {
    const m = Math.floor(ms / MINUTE);
    const s = Math.round((ms % MINUTE) / 1000);
    return s ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(ms / HOUR);
  const m = Math.round((ms % HOUR) / MINUTE);
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** Time left until a deadline: "in 23h 10m", or "expired". */
export function timeLeft(value: string | null | undefined, now: number = Date.now()): string {
  const t = parseTime(value);
  if (t === null) return "no expiry";
  const diff = t - now;
  if (diff <= 0) return "expired";
  return `in ${duration(diff - (diff % MINUTE) || diff)}`;
}

export function cost(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 100) return `$${value.toFixed(2)}`;
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

export function compactNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  if (Math.abs(value) < 1000) return String(value);
  if (Math.abs(value) < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A shortened id for dense lists: "run_01JB3K…9XQ4". Full ids stay in titles and copy buttons. */
export function shortId(id: string, head = 12, tail = 4): string {
  if (id.length <= head + tail + 1) return id;
  return `${id.slice(0, head)}…${id.slice(-tail)}`;
}

export function statusLabel(status: string): string {
  return status.replace(/_/g, " ");
}

export function titleCase(text: string): string {
  return text.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/** Compact JSON for one-line previews. */
export function inlineJson(value: unknown, max = 96): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "";
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
