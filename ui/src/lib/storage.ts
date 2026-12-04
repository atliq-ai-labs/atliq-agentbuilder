/** localStorage helpers that never throw (private windows, blocked storage, quota). */

export function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as T);
  } catch {
    return null;
  }
}

export function writeJson(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function removeKey(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export interface Draft {
  text: string;
  /** The live version the draft was started from. */
  baseVersion: number;
  savedAt: number;
}

export const draftKey = (agentId: string): string => `atliq:draft:${agentId}`;

export function loadDraft(agentId: string): Draft | null {
  const d = readJson<Draft>(draftKey(agentId));
  return d && typeof d.text === "string" && typeof d.baseVersion === "number" ? d : null;
}

export function saveDraft(agentId: string, draft: Draft): void {
  writeJson(draftKey(agentId), draft);
}

export function clearDraft(agentId: string): void {
  removeKey(draftKey(agentId));
}

const SESSION_HINT = "atliq:signed-in";

/**
 * Whether this browser has signed in here before. Without it the console skips the session check on load,
 * so a first visit does not log a failed request before the sign-in page appears.
 */
export function hasSessionHint(): boolean {
  try {
    return localStorage.getItem(SESSION_HINT) === "1";
  } catch {
    return true; // storage blocked: ask the service
  }
}

export function setSessionHint(signedIn: boolean): void {
  try {
    if (signedIn) localStorage.setItem(SESSION_HINT, "1");
    else localStorage.removeItem(SESSION_HINT);
  } catch {
    /* ignore */
  }
}
