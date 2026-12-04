import { expect, test } from "@playwright/test";
import { connect, editorLines, login, replaceYaml } from "./helpers";

// The Editor acceptance row: create an agent by dragging nodes and connecting them; the YAML tab matches; editing
// the YAML updates the canvas; validation errors mark nodes; editing an approval policy and testing a rule; Save and
// publish creates a version; a test run shows live statuses; the Export dialog lists the files.
test("build, edit, validate, publish, test and export an agent", async ({ page }) => {
  const stamp = Date.now().toString(36);
  const slug = `e2e-${stamp}`;
  await login(page);
  await page.goto("/agents");

  // ---- create from the blank template
  await page.getByRole("button", { name: "New agent" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New agent" });
  await dialog.getByLabel("Name").fill(`E2E ${stamp}`);
  await expect(dialog.getByLabel("Id")).toHaveValue(slug);
  await dialog.getByRole("button", { name: "Create agent" }).click();
  await expect(page).toHaveURL(new RegExp(`/agents/${slug}/edit`));
  await expect(page.getByTestId("version-chip")).toContainText("v1");
  await expect(page.getByText("Saving publishes immediately")).toBeVisible();

  // ---- drag two nodes from the palette onto the canvas
  const canvas = page.getByTestId("canvas");
  const box = (await canvas.boundingBox())!;
  await page.locator('[data-step-type="llm"]').dragTo(canvas, { targetPosition: { x: 140, y: box.height - 170 } });
  await expect(page.locator('.react-flow__node[data-id="llm_1"]')).toBeVisible();
  await page.locator('[data-step-type="end"]').dragTo(canvas, { targetPosition: { x: box.width - 330, y: box.height - 170 } });
  await expect(page.locator('.react-flow__node[data-id="end_1"]')).toBeVisible();
  await expect(page.getByTestId("dirty-badge")).toBeVisible();

  // ---- connect llm_1 to end_1 with the mouse
  await connect(
    page,
    page.locator('.react-flow__node[data-id="llm_1"] .react-flow__handle[data-handleid="next"]'),
    page.locator('.react-flow__node[data-id="end_1"] .react-flow__handle[data-handleid="in"]'),
  );
  await expect(page.locator('.react-flow__edge[aria-label^="llm_1 to end_1"]')).toHaveCount(1);

  // ---- the YAML tab matches the canvas
  await page.getByRole("tab", { name: "YAML" }).click();
  await expect(page.locator(".cx-yaml .cm-content")).toContainText("id: llm_1");
  const lines = (await editorLines(page)).join("\n");
  expect(lines).toMatch(/id: llm_1[\s\S]*next: end_1/);
  expect(lines).toContain("positions:");

  // ---- editing the YAML updates the canvas
  const edited = lines.replace(/(\n\s*)- (?=\{id: done|id: done)/, "$1- {id: rejected, type: end, output: {status: rejected}}$1- ");
  expect(edited).not.toBe(lines);
  await replaceYaml(page, edited);
  await page.getByRole("tab", { name: "Canvas" }).click();
  await expect(page.locator('.react-flow__node[data-id="rejected"]')).toBeVisible();

  // ---- validation errors mark nodes: llm_1 has no prompt yet
  await expect(page.locator('.react-flow__node[data-id="llm_1"]')).toContainText(/error/i);
  await page.getByRole("button", { name: /^Problems/ }).click();
  const problem = page.getByRole("list", { name: "Problem list" }).getByRole("button").first();
  await expect(problem).toBeVisible();
  await problem.click();
  await expect(page.getByTestId("form-llm")).toBeVisible();
  await page.getByLabel("Prompt").fill("Rewrite this politely: {{ input.question }}");
  await expect(page.locator('.react-flow__node[data-id="llm_1"]')).not.toContainText(/\d error/i);

  // ---- an approval step with a policy rule, and the rule tester
  await page.locator('[data-step-type="approval"]').click();
  await expect(page.getByTestId("form-approval")).toBeVisible();
  await page.getByRole("button", { name: "Add field" }).click();
  await page.getByLabel("Field 1").fill("amount");
  await page.getByLabel("Value of amount").fill("8400");
  await page.getByRole("button", { name: "Add rule" }).click();
  await page.getByLabel("When", { exact: true }).fill("{{ payload.amount > 5000 }}");
  await page.getByLabel("Required roles").fill("finance_lead");
  await page.getByLabel("Required roles").press("Enter");
  await page.getByRole("button", { name: "Test rule" }).click();
  await expect(page.getByTestId("rule-result")).toContainText(/Needs approval/);
  await expect(page.getByTestId("rule-result")).toContainText(/finance_lead/);

  // the approval step needs somewhere to go on approval and on rejection
  await page.getByLabel("When approved").selectOption("end_1");
  await page.getByLabel("When rejected (on_reject)").selectOption("rejected");
  await expect(page.locator('.react-flow__edge[aria-label^="approval_1 to end_1"]')).toHaveCount(1);

  // ---- save and publish creates version 2
  await page.getByRole("button", { name: "Save and publish" }).click();
  const save = page.getByRole("dialog", { name: "Save and publish" });
  await expect(save).toContainText("makes it live immediately");
  await save.getByLabel("Note").fill("e2e: canvas and policy");
  await save.getByRole("button", { name: "Save and publish" }).click();
  await expect(page.getByTestId("version-chip")).toContainText("v2", { timeout: 15_000 });
  await expect(page.getByTestId("dirty-badge")).toHaveCount(0);

  // ---- a test run shows live node statuses
  await page.getByRole("button", { name: "Run test" }).first().click();
  const panel = page.getByTestId("run-test-panel");
  await panel.getByRole("button", { name: "Run test" }).click();
  await expect(panel.getByRole("region", { name: "Test run" })).toBeVisible();
  await expect(page.locator('.react-flow__node[data-id="answer"]')).toContainText(/succeeded/i, { timeout: 20_000 });
  await expect(page.locator('.react-flow__node[data-id="done"]')).toContainText(/succeeded/i, { timeout: 20_000 });
  await expect(panel.getByRole("region", { name: "Test run" })).toContainText(/succeeded/i);

  // ---- the export dialog lists the files of the project
  await page.getByRole("button", { name: "Export" }).click();
  const exportDialog = page.getByRole("dialog", { name: /Export/ });
  for (const file of ["agent.yaml", "tools.py", "pyproject.toml"]) await expect(exportDialog.getByRole("treeitem", { name: new RegExp(file) }).first()).toBeVisible();
  await expect(exportDialog).toContainText(/Secrets are not exported/);
  await exportDialog.getByLabel("Include sample inputs from recent runs").check();
  const download = page.waitForEvent("download");
  await exportDialog.getByRole("button", { name: "Download project" }).click();
  expect((await download).suggestedFilename()).toMatch(/\.zip$/);

  // ---- unsaved changes survive a reload
  await page.keyboard.press("Escape");
  await page.locator('[data-step-type="end"]').click();
  await expect(page.getByTestId("dirty-badge")).toBeVisible();
  await page.waitForTimeout(600);
  await page.reload();
  await expect(page.getByText(/Restored unsaved changes/)).toBeVisible();
  await expect(page.locator('.react-flow__node[data-id="end_2"]')).toBeVisible();
});
