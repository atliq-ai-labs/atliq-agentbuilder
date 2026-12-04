import { expect, test } from "@playwright/test";
import { apiGet, login, startRun } from "./helpers";

test.describe("approvals inbox", () => {
  test("a permitted approver approves, the run completes and the next item opens", async ({ page, request }) => {
    await login(page);
    const first = await startRun(request, "approval-demo", { order_id: "O-1042", message: "I want a refund" }, { id: "care-1", roles: ["care"] });
    const second = await startRun(request, "approval-demo", { order_id: "O-1042", message: "Refund please, order arrived damaged" }, { id: "care-2", roles: ["care"] });
    expect(first.status).toBe("waiting_approval");
    expect(second.status).toBe("waiting_approval");

    await page.goto("/approvals");
    await expect(page.getByTestId("pending-count")).toBeVisible();
    const detail = page.getByTestId("approval-detail");
    await expect(detail).toBeVisible();
    // evidence, policy outcome and the form of editable fields
    await expect(detail.getByText("Payload to decide")).toBeVisible();
    await expect(detail.getByText("Run input")).toBeVisible();
    await detail.getByRole("tab", { name: "Policy outcome" }).click();
    await expect(detail).toContainText("finance_lead");
    await expect(detail).toContainText(/Separation of duties/i);
    await detail.getByRole("tab", { name: "Evidence" }).click();
    await expect(detail.getByLabel("amount")).toHaveValue("8400");

    const before = await page.getByTestId("approval-row").count();
    const openId = new URL(page.url()).searchParams.get("id");
    await detail.getByLabel("Comment").fill("Checked the delivery record");
    await detail.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(page.getByTestId("approval-row")).toHaveCount(before - 1);
    // the next pending item opened
    await expect.poll(() => new URL(page.url()).searchParams.get("id")).not.toBe(openId);
    await expect(page.getByTestId("approval-detail")).toBeVisible();

    // the approved run finishes
    const decided = [first, second].find((r) => r.id);
    expect(decided).toBeTruthy();
    await expect
      .poll(async () => {
        const statuses = await Promise.all([first, second].map(async (r) => (await apiGet(request, `/v1/runs/${r.id}`)).status as string));
        return statuses.includes("succeeded");
      }, { timeout: 30_000 })
      .toBeTruthy();
  });

  test("Edit and approve changes the payload used downstream", async ({ page, request }) => {
    await login(page);
    const run = await startRun(request, "approval-demo", { order_id: "O-1042", message: "Please refund part of it" }, { id: "care-3", roles: ["care"] });
    await page.goto(`/approvals`);
    // open this run's approval
    const rows = page.getByTestId("approval-row");
    await expect(rows.first()).toBeVisible();
    const approvals = await apiGet(request, `/v1/approvals?status=pending&run_id=${run.id}`);
    await page.goto(`/approvals?id=${approvals.data[0].id}`);
    const detail = page.getByTestId("approval-detail");
    await expect(detail.getByRole("button", { name: "Edit and approve" })).toBeDisabled();
    await detail.getByLabel("amount").fill("4000");
    await detail.getByRole("button", { name: "Edit and approve" }).click();
    await expect
      .poll(async () => {
        const body = await apiGet(request, `/v1/runs/${run.id}`);
        return JSON.stringify(body.output ?? "");
      }, { timeout: 30_000 })
      .toContain("4000");
  });

  test("buttons are disabled with an explanation when separation of duties applies", async ({ page, request }) => {
    await login(page);
    // the run's principal is the console account itself
    const run = await startRun(request, "approval-demo", { order_id: "O-1042", message: "My own refund" }, { id: "admin", roles: ["care"] });
    expect(run.status).toBe("waiting_approval");
    const approvals = await apiGet(request, `/v1/approvals?status=pending&run_id=${run.id}`);
    await page.goto(`/approvals?id=${approvals.data[0].id}`);
    const detail = page.getByTestId("approval-detail");
    await expect(detail.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
    await expect(detail.getByRole("button", { name: "Reject" })).toBeDisabled();
    await expect(detail.getByTestId("decision-reason")).toContainText(/Separation of duties/i);
  });

  test("Reject follows on_reject", async ({ page, request }) => {
    await login(page);
    const run = await startRun(request, "approval-demo", { order_id: "O-1042", message: "Refund, never mind" }, { id: "care-4", roles: ["care"] });
    const approvals = await apiGet(request, `/v1/approvals?status=pending&run_id=${run.id}`);
    await page.goto(`/approvals?id=${approvals.data[0].id}`);
    const detail = page.getByTestId("approval-detail");
    await detail.getByRole("button", { name: "Reject" }).click(); // first click arms the confirmation
    await detail.getByRole("button", { name: /Reject .*\?/ }).click();
    await expect
      .poll(async () => JSON.stringify((await apiGet(request, `/v1/runs/${run.id}`)).output ?? ""), { timeout: 30_000 })
      .toContain("rejected");
  });
});
