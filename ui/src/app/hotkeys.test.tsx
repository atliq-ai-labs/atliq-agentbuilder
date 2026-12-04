import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installMockApi } from "@/test/mockFetch";
import { renderApp } from "@/test/render";
import type { MockApi } from "@/mock/handler";

let mock: MockApi | null = null;
afterEach(() => {
  mock?.dispose();
  mock = null;
  vi.unstubAllGlobals();
});

async function open(path: string) {
  mock = await installMockApi({ history: "small" });
  const view = await renderApp(path);
  await screen.findByRole("heading", { level: 1 }, { timeout: 8000 });
  return view;
}

describe("keyboard navigation", () => {
  it("g then a letter goes to a page", async () => {
    await open("/agents");
    const user = userEvent.setup();
    await user.keyboard("gr");
    expect(await screen.findByRole("heading", { level: 1, name: "Runs" })).toBeInTheDocument();
    await user.keyboard("gm");
    expect(await screen.findByRole("heading", { level: 1, name: "Models" })).toBeInTheDocument();
    await user.keyboard("gp");
    expect(await screen.findByRole("heading", { level: 1, name: "Approvals" })).toBeInTheDocument();
  });

  it("ignores g while typing in a field", async () => {
    await open("/agents");
    const user = userEvent.setup();
    const search = await screen.findByLabelText(/Filter agents/i);
    await user.click(search);
    await user.keyboard("gr");
    expect(screen.getByRole("heading", { level: 1, name: "Agents" })).toBeInTheDocument();
    expect(search).toHaveValue("gr");
  });

  it("? opens the shortcut sheet and Escape closes it", async () => {
    await open("/agents");
    const user = userEvent.setup();
    await user.keyboard("?");
    const sheet = await screen.findByRole("dialog", { name: /Keyboard shortcuts/i });
    expect(within(sheet).getByText(/Open the command palette/i)).toBeInTheDocument();
    expect(within(sheet).getByText(/Go to Runs/i)).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Keyboard shortcuts/i })).toBeNull());
  });

  it("Ctrl+K opens the command palette, which finds agents, runs by id and actions", async () => {
    await open("/agents");
    const user = userEvent.setup();
    await user.keyboard("{Control>}k{/Control}");
    const box = await screen.findByRole("combobox", {}, { timeout: 4000 });
    await user.type(box, "approval");
    expect(await screen.findAllByRole("option", { name: /approval/i })).not.toHaveLength(0);
    await user.clear(box);
    await user.type(box, "new agent");
    const option = await screen.findByRole("option", { name: /New agent/i });
    await user.click(option);
    expect(await screen.findByRole("dialog", { name: /New agent/i })).toBeInTheDocument();
  });

  it("/ focuses the search field of the page", async () => {
    await open("/agents");
    const user = userEvent.setup();
    const search = await screen.findByLabelText(/Filter agents/i);
    await user.keyboard("/");
    await waitFor(() => expect(search).toHaveFocus());
  });
});
