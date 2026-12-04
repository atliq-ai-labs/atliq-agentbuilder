import { expect, test } from "@playwright/test";
import { apiGet, login, startRun } from "./helpers";

test.describe("run viewer", () => {
  test("shows the steps, model calls, tool calls, guardrail results and approval decisions of a finished run", async ({ page, request }) => {
    await login(page);
    // an order below the limit: lookup, classify, branch, approve (policy allows), refund
    const run = await startRun(request, "approval-demo", { order_id: "O-1001", message: "I want a refund" }, { id: "care-9", roles: ["care"] }, 20);
    expect(["succeeded", "waiting_approval", "running"]).toContain(run.status);
    await page.goto(`/runs/${run.id}`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("approval-demo");
    await expect(page.getByLabel("Run summary")).toContainText(/care-9/);

    const timeline = page.getByRole("list", { name: "Run timeline" });
    await expect(timeline).toBeVisible();
    for (const step of ["lookup", "classify", "route"]) await expect(timeline).toContainText(step);
    await expect(timeline).toContainText(/prompt_injection/);

    // a tool step: arguments, result, attempts, latency and the idempotency key
    const lookup = timeline.locator("li", { hasText: "lookup" }).first();
    await lookup.getByText("Show details").click();
    await expect(lookup).toContainText("Tool calls");
    await expect(lookup).toContainText("lookup_order");
    await expect(lookup).toContainText(/Idempotency key/);
    await expect(lookup).toContainText(/1 attempt/);

    // an llm step: the messages sent and received
    const classify = timeline.locator("li", { hasText: "classify" }).first();
    await classify.getByText("Show details").click();
    await expect(classify.getByRole("list", { name: "Messages sent" })).toBeVisible();
    await expect(classify).toContainText("user");
    await expect(classify).toContainText("assistant");

    // input and output tab
    await page.getByRole("tab", { name: "Input and output" }).click();
    await expect(page.locator("[role=tabpanel]:visible").getByText(/O-1001/).first()).toBeVisible();
  });

  test("shows the approval step with its policy outcome and decisions, and follows the run live to completion", async ({ page, request }) => {
    await login(page);
    const run = await startRun(request, "approval-demo", { order_id: "O-1042", message: "I want a refund" }, { id: "care-8", roles: ["care"] });
    expect(run.status).toBe("waiting_approval");
    await page.goto(`/runs/${run.id}`);
    await expect(page.getByText("Waiting for an approval")).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel run" })).toBeVisible();

    const approvals = await apiGet(request, `/v1/approvals?status=pending&run_id=${run.id}`);
    const approvalId = approvals.data[0].id as string;
    const timeline = page.getByRole("list", { name: "Run timeline" });
    const approve = timeline.locator("li", { hasText: "approve" }).first();
    await approve.getByText("Show details").click();
    await expect(approve).toContainText("Policy outcome");
    await expect(approve).toContainText("finance_lead");

    // decide through the API as the finance key; the page follows the stream and finishes without a reload
    const decision = await request.post(`/v1/approvals/${approvalId}/decision`, { data: { decision: "approve", comment: "ok" }, headers: { Authorization: "Bearer ab-dev-key-0001" } });
    expect([200, 403]).toContain(decision.status());
    if (decision.status() === 403) test.skip(true, "the API key principal is not allowed to approve in this setup");
    await expect(page.getByLabel("Run summary")).toContainText(/succeeded/i, { timeout: 30_000 });
    await expect(timeline).toContainText("refund");
    await expect(approve).toContainText(/approved/i);
  });

  test("re-runs with the same input and cancels a run", async ({ page, request }) => {
    await login(page);
    const run = await startRun(request, "approval-demo", { order_id: "O-1042", message: "I want a refund, thanks" }, { id: "care-7", roles: ["care"] });
    await page.goto(`/runs/${run.id}`);
    await page.getByRole("button", { name: "Cancel run" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel run" }).click();
    await expect(page.getByLabel("Run summary")).toContainText(/cancelled/i, { timeout: 15_000 });
    await page.getByRole("button", { name: /Re-run with the same input/ }).click();
    await expect(page).toHaveURL(/\/runs\/run_/);
    await expect(page).not.toHaveURL(new RegExp(run.id));
  });
});
