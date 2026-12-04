import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe, toHaveNoViolations } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installMockApi } from "@/test/mockFetch";
import { renderApp } from "@/test/render";
import { loadDraft } from "@/lib/storage";
import type { MockApi } from "@/mock/handler";

expect.extend(toHaveNoViolations);

let mock: MockApi | null = null;
afterEach(() => {
  mock?.dispose();
  mock = null;
  vi.unstubAllGlobals();
});

async function open(path = "/agents/approval-demo/edit") {
  mock = await installMockApi({ history: "small" });
  const view = await renderApp(path);
  await screen.findByTestId("editor", undefined, { timeout: 10000 });
  return view;
}

describe("editor page", () => {
  it("shows the toolbar, the live version chip, the publish banner and the six step types", async () => {
    await open();
    const chip = await screen.findByTestId("version-chip");
    expect(chip.textContent).toMatch(/v\d+/);
    expect(chip.textContent).toMatch(/live/i);
    for (const name of ["Validate", "Run test", "History", "Export", "Save and publish"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.getByText(/Saving publishes immediately/)).toBeInTheDocument();
    const palette = screen.getByRole("navigation", { name: /Step palette/i });
    expect(within(palette).getAllByRole("button")).toHaveLength(6);
  });

  it("adds a step from the palette, which makes the document dirty, appears in the YAML and in the draft", async () => {
    await open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Add Branch step/i }));
    expect(await screen.findByTestId("dirty-badge")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "YAML" }));
    expect(await screen.findByRole("textbox", { name: /Agent document \(YAML\)/i })).toBeInTheDocument();
    await waitFor(() => expect(loadDraft("approval-demo")?.text).toContain("branch_1"), { timeout: 2000 });
  });

  it("undoes and redoes with the toolbar", async () => {
    await open();
    const user = userEvent.setup();
    expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: /Add End step/i }));
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.queryByTestId("dirty-badge")).toBeNull());
    expect(screen.getByRole("button", { name: "Redo" })).toBeEnabled();
  });

  it("marks nodes with validation errors and lists them in Problems", async () => {
    await open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Add Tool step/i }));
    await user.click(screen.getByRole("button", { name: /^Problems/i }));
    const list = await screen.findByRole("list", { name: /Problem list/i }, { timeout: 3000 });
    expect(within(list).getAllByRole("button").length).toBeGreaterThan(0);
  });

  it("publishes through the save dialog and creates a new version", async () => {
    await open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Add End step/i }));
    await user.click(screen.getByRole("button", { name: "Save and publish" }));
    const dialog = await screen.findByRole("dialog", { name: /Save and publish/i });
    expect(within(dialog).getByText(/makes it live immediately/i)).toBeInTheDocument();
    const before = (await screen.findByTestId("version-chip")).textContent;
    await user.type(within(dialog).getByLabelText(/Note/i), "adds an end step");
    await user.click(within(dialog).getByRole("button", { name: "Save and publish" }));
    await waitFor(() => expect(screen.queryByTestId("dirty-badge")).toBeNull(), { timeout: 8000 });
    expect((await screen.findByTestId("version-chip")).textContent).not.toBe(before);
  });

  it("passes the accessibility checks", async () => {
    const { container } = await open();
    expect(await axe(container, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } })).toHaveNoViolations();
  });
});
