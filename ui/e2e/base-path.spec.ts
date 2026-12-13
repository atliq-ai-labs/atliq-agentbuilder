import { createHmac } from "node:crypto";
import { expect, test, type BrowserContext } from "@playwright/test";

// The console below a base path, behind a path-stripping proxy, with the platform's session cookie.
// Skipped unless E2E_BASE_PATH is set (see playwright.config.ts).
const BASE = process.env.E2E_BASE_PATH ?? "";
const ORIGIN = new URL(process.env.E2E_BASE_URL ?? "http://localhost:8710").origin;
const KEY = Buffer.from(process.env.E2E_PLATFORM_KEY ?? "YXRsaXEtZTJlLXBsYXRmb3JtLXNlc3Npb24ta2V5LTAwMDE=", "base64");
const RAG_INTERNAL_URL = process.env.E2E_RAG_INTERNAL_URL ?? "http://rag:8701";
const API_KEY = process.env.E2E_API_KEY ?? "ab-dev-key-0001";

test.skip(!BASE, "set E2E_BASE_PATH=/builder (and run the service with BASE_PATH) to run the base path specs");

const b64 = (data: Buffer | string) => Buffer.from(data).toString("base64url");

/** What the platform does at sign-in: a compact HS256 token with the user and roles. */
function platformToken(user: string, roles: string[], issuer = "atliq-platform"): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify({ sub: user, roles, claims: {}, run_id: "platform", agent: "platform", iss: issuer, iat: now, exp: now + 43200 }));
  const signature = createHmac("sha256", KEY).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

async function signIn(context: BrowserContext, user: string, roles: string[]): Promise<void> {
  await context.addCookies([{ name: "atliq_session", value: platformToken(user, roles), url: ORIGIN }]);
}

test.describe("below a base path with the platform session", () => {
  test("an anonymous browser is sent to the platform sign-in and told where to come back to", async ({ page }) => {
    await page.goto(`${BASE}/runs?status=failed`);
    await expect(page).toHaveURL(/\/login\?next=%2Fbuilder%2Fruns%3Fstatus%3Dfailed$/);
    await expect(page.getByRole("heading", { name: "Platform sign-in" })).toBeVisible();
  });

  test("a forged cookie is not a session", async ({ page, context }) => {
    await context.addCookies([{ name: "atliq_session", value: platformToken("mallory", ["finance_lead"], "someone-else"), url: ORIGIN }]);
    await page.goto(`${BASE}/agents`);
    await expect(page).toHaveURL(/\/login\?next=/);
    const me = await page.request.get(`${BASE}/auth/me`);
    expect(me.status()).toBe(401);
  });

  test("the console works below the base path: links, API calls, switcher, roles from the token", async ({ page, context }) => {
    await signIn(context, "maya", ["care", "ops"]);
    const requests: string[] = [];
    const bad: string[] = [];
    page.on("request", (r) => requests.push(new URL(r.url()).pathname));
    page.on("response", (r) => {
      if (r.status() >= 400 && new URL(r.url()).origin === ORIGIN) bad.push(`${r.status()} ${new URL(r.url()).pathname}`);
    });
    page.on("pageerror", (e) => bad.push(`pageerror ${e.message}`));

    await page.goto(`${BASE}/`);
    await expect(page).toHaveURL(new RegExp(`${BASE}/agents$`));
    const nav = page.getByRole("navigation", { name: "Primary" });
    for (const [name, path] of [["Agents", "/agents"], ["Runs", "/runs"], ["Approvals", "/approvals"], ["Tools", "/tools"]] as const) {
      await expect(nav.getByRole("link", { name })).toHaveAttribute("href", `${BASE}${path}`);
    }
    await nav.getByRole("link", { name: "Tools" }).click();
    await expect(page).toHaveURL(new RegExp(`${BASE}/tools$`));
    await expect(page.getByRole("heading", { level: 1, name: "Tools" })).toBeVisible();
    // the wordmark goes to the platform home, the switcher lists both products
    await expect(page.getByRole("link", { name: /Atliq AI AgentBuilder, home/ })).toHaveAttribute("href", "/");
    await page.getByLabel("Switch product").click();
    const switcher = page.getByTestId("product-switcher");
    await expect(switcher.getByRole("link", { name: "Enterprise RAG" })).toHaveAttribute("href", "/rag/ui/pipelines");
    await expect(switcher.getByRole("link", { name: "AgentBuilder" })).toHaveAttribute("aria-current", "page");
    await page.keyboard.press("Escape");
    // the account menu shows the token's user and roles, not the console account's
    await page.getByRole("button", { name: /Account menu for maya/ }).click();
    await expect(page.getByRole("menu", { name: "Account" })).toContainText("maya · care, ops");
    await page.keyboard.press("Escape");

    // a reload on a deep link below the base path serves the same console
    await page.goto(`${BASE}/models`);
    await expect(page.getByRole("heading", { level: 1, name: "Models" })).toBeVisible();

    const api = requests.filter((p) => p.includes("/v1/") || p.includes("/auth/"));
    expect(api.length).toBeGreaterThan(0);
    expect(api.filter((p) => !p.startsWith(`${BASE}/`))).toEqual([]);
    expect(requests.filter((p) => p.endsWith(".js") || p.endsWith(".css")).filter((p) => !p.startsWith(`${BASE}/`))).toEqual([]);
    expect(bad.filter((m) => !m.includes("/rag/"))).toEqual([]);
  });

  test("the knowledge tool form offers the pipelines and fills the form from a link", async ({ page, context }) => {
    await signIn(context, "maya", ["ops"]);
    await page.goto(`${BASE}/tools?new=knowledge&collection=policies`);
    const pipeline = page.getByRole("combobox", { name: "Pipeline" });
    await expect(pipeline).toHaveValue("policies");
    await expect(pipeline.locator("option")).toHaveText(["Choose a pipeline", "handbook · 3 documents", "policies · 12 documents"]);
    await expect(page.getByLabel(/Service URL/)).toHaveValue(RAG_INTERNAL_URL);
    await expect(page.getByPlaceholder("lookup_order")).toHaveValue("search_policies");
    await pipeline.selectOption("handbook");
    await expect(pipeline).toHaveValue("handbook");
    await expect(page.getByText(/Suggested name: rag_handbook_key/)).toBeVisible();
  });

  test("a run is shown and followed live through the proxy; roles of the token decide approvals", async ({ page, context, request }) => {
    await signIn(context, "fin-1", ["finance_lead"]);
    const started = await request.post(`${ORIGIN}${BASE}/v1/agents/approval-demo/runs`, {
      data: { input: { order_id: "O-1042", message: "I want a refund" }, principal: { id: "care-5", roles: ["care"] }, wait: 10 },
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    const run = (await started.json()) as { id: string; status: string };
    expect(run.status).toBe("waiting_approval");
    await page.goto(`${BASE}/runs/${run.id}`);
    await expect(page.getByText("Waiting for an approval")).toBeVisible();
    await page.goto(`${BASE}/approvals`);
    const detail = page.getByTestId("approval-detail");
    await expect(detail).toBeVisible();
    await detail.getByLabel("Comment").fill("Checked");
    await detail.getByRole("button", { name: "Approve", exact: true }).click();
    await page.goto(`${BASE}/runs/${run.id}`);
    await expect(page.getByLabel("Run summary")).toContainText(/succeeded/i, { timeout: 30_000 });
  });

  test("state-changing calls with the cookie need the proof of origin; the console sends it", async ({ page, context }) => {
    await signIn(context, "maya", ["ops"]);
    const url = `${ORIGIN}${BASE}/v1/secrets/e2e_csrf_key`;
    const bare = await page.request.put(url, { data: { value: "v" } });
    expect(bare.status()).toBe(403);
    const cross = await page.request.put(url, { data: { value: "v" }, headers: { Origin: "https://evil.example" } });
    expect(cross.status()).toBe(403);
    const marked = await page.request.put(url, { data: { value: "v" }, headers: { "X-Requested-By": "e2e" } });
    expect(marked.status()).toBe(200);
    // and through the page: the Secrets tab stores one
    await page.goto(`${BASE}/tools?tab=secrets`);
    const name = `e2e_ui_key_${Date.now()}`;
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByLabel("Value", { exact: true }).fill("value-1");
    await page.getByRole("button", { name: "Store secret" }).click();
    await expect(page.getByText(name).first()).toBeVisible();
  });

  test("signing out goes through the platform and the console asks for a sign-in again", async ({ page, context }) => {
    await signIn(context, "maya", ["ops"]);
    await page.goto(`${BASE}/agents`);
    await page.getByRole("button", { name: /Account menu for maya/ }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login/);
    await page.goto(`${BASE}/agents`);
    await expect(page).toHaveURL(/\/login\?next=/);
  });
});
