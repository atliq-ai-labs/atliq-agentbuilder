import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";

export const API_KEY = process.env.E2E_API_KEY ?? "ab-dev-key-0001";

/** Signs in through the session endpoint, so the browser context holds the HttpOnly cookie. The console only asks the
 * service for the session of a browser that has signed in before (a hint in local storage), so the hint is set too. */
export async function login(page: Page): Promise<void> {
  const response = await page.request.post("/auth/login", { data: { user: "admin", password: "admin" } });
  expect(response.ok()).toBeTruthy();
  await page.addInitScript(() => localStorage.setItem("atliq:signed-in", "1"));
}

export async function apiPost<T>(request: APIRequestContext, url: string, data: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const response = await request.post(url, { data, headers: { Authorization: `Bearer ${API_KEY}`, ...headers } });
  return { status: response.status(), body: (await response.json()) as T };
}

export async function startRun(request: APIRequestContext, agent: string, input: unknown, principal?: { id: string; roles: string[] }, wait = 10) {
  const { body } = await apiPost<{ id: string; status: string }>(request, `/v1/agents/${agent}/runs`, { input, principal, wait });
  return body;
}

/** Drags from the centre of one handle to the centre of another with real mouse events. */
export async function connect(page: Page, from: Locator, to: Locator): Promise<void> {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  if (!a || !b) throw new Error("A handle is not visible");
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 6 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
}

/** The text of a CodeMirror editor (the YAML tab is short enough to be rendered completely). */
export async function editorLines(page: Page): Promise<string[]> {
  return page.locator(".cx-yaml .cm-line").allInnerTexts();
}

/** Replaces the whole document of the YAML editor by typing it in. */
export async function replaceYaml(page: Page, text: string): Promise<void> {
  const content = page.locator(".cx-yaml .cm-content");
  await content.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.insertText(text);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function apiGet<T = any>(request: APIRequestContext, url: string): Promise<T> {
  const response = await request.get(url, { headers: { Authorization: `Bearer ${API_KEY}` } });
  return (await response.json()) as T;
}
