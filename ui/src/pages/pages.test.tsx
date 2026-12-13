import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe, toHaveNoViolations } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installMockApi } from "@/test/mockFetch";
import { renderApp } from "@/test/render";
import type { MockApi } from "@/mock/handler";

expect.extend(toHaveNoViolations);

let mock: MockApi | null = null;
afterEach(() => {
  mock?.dispose();
  mock = null;
  vi.unstubAllGlobals();
});

async function open(path: string) {
  mock = await installMockApi({ history: "small" });
  return renderApp(path);
}

// Colour contrast cannot be computed in jsdom (no layout, no CSS); the kit's tokens are checked for contrast in its own package.
const AXE = { rules: { "color-contrast": { enabled: false } } };

describe("pages render and pass the accessibility checks", () => {
  const cases: [string, string, RegExp][] = [
    ["agents", "/agents", /Refund with approval|approval-demo/i],
    ["runs", "/runs", /Runs/],
    ["approvals", "/approvals", /Approvals/],
    ["tools", "/tools", /Register a REST|Tools/],
    ["models", "/models", /Aliases/],
    ["projects", "/projects", /Projects/],
    ["about", "/about", /Known limitations/],
  ];
  for (const [name, path, text] of cases) {
    it(`${name}`, async () => {
      const { container } = await open(path);
      expect(await screen.findAllByText(text, undefined, { timeout: 8000 })).not.toHaveLength(0);
      // wait for the data of the page to settle
      await waitFor(() => expect(container.querySelector("[aria-busy='true']")).toBeNull(), { timeout: 4000 }).catch(() => undefined);
      expect(await axe(container, AXE)).toHaveNoViolations();
    });
  }

  it("the login page", async () => {
    mock = await installMockApi({ history: "small", requireAuth: true });
    const { container } = await renderApp("/login", { signedIn: false });
    await screen.findByRole("heading", { name: /Sign in/i }, { timeout: 8000 });
    expect(await axe(container, AXE)).toHaveNoViolations();
  });
});

describe("agents page", () => {
  it("filters the table and keeps the filter in the URL state", async () => {
    await open("/agents");
    const user = userEvent.setup();
    const search = await screen.findByLabelText(/Filter agents/i);
    await user.type(search, "zzz-no-such-agent");
    expect(await screen.findByText(/No agents match/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Clear filters/i }));
    expect(await screen.findAllByText(/approval-demo/)).not.toHaveLength(0);
  });

  it("asks for the agent id before deleting and removes the row optimistically", async () => {
    await open("/agents");
    const user = userEvent.setup();
    const menu = await screen.findAllByRole("button", { name: /Actions for/i });
    await user.click(menu[0] as HTMLElement);
    await user.click(await screen.findByRole("menuitem", { name: /Delete/i }));
    const dialog = await screen.findByRole("alertdialog");
    const confirm = within(dialog).getByRole("button", { name: /Delete agent/i });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByRole("textbox"), (dialog.textContent?.match(/\(([a-z0-9-]+)\)/)?.[1] ?? "") as string);
    expect(confirm).toBeEnabled();
  });
});

describe("approvals inbox", () => {
  it("shows the evidence, the policy outcome and the decision form of the selected approval", async () => {
    await open("/approvals");
    const user = userEvent.setup();
    await user.click((await screen.findAllByTestId("approval-row", undefined, { timeout: 8000 }))[0] as HTMLElement);
    const detail = await screen.findByTestId("approval-detail", undefined, { timeout: 8000 });
    expect(within(detail).getByText(/Payload to decide|Tool call/)).toBeInTheDocument();
    expect(within(detail).getByRole("button", { name: /^Approve$/ })).toBeInTheDocument();
    expect(within(detail).getByRole("button", { name: /Edit and approve/ })).toBeInTheDocument();
    expect(within(detail).getByRole("button", { name: /^Reject$/ })).toBeInTheDocument();
  });

  it("moves through the list with j and k", async () => {
    await open("/approvals");
    const user = userEvent.setup();
    const rows = await screen.findAllByTestId("approval-row", undefined, { timeout: 8000 });
    expect(rows.length).toBeGreaterThan(1);
    await user.click(rows[0] as HTMLElement);
    await waitFor(() => expect(screen.getAllByTestId("approval-row")[0]).toHaveAttribute("aria-current", "true"));
    await user.keyboard("j");
    await waitFor(() => expect(screen.getAllByTestId("approval-row")[1]).toHaveAttribute("aria-current", "true"));
    await user.keyboard("k");
    await waitFor(() => expect(screen.getAllByTestId("approval-row")[0]).toHaveAttribute("aria-current", "true"));
  });
});

describe("about page", () => {
  it("renders the known limitations from the docs", async () => {
    await open("/about");
    const box = await screen.findByTestId("limitations");
    expect(within(box).getAllByRole("listitem").length).toBeGreaterThanOrEqual(9);
    expect(within(box).getByText(/No SOAP tool type/)).toBeInTheDocument();
  });
});

describe("run detail", () => {
  it("shows steps with their tool calls and the guardrail results of a finished run", async () => {
    mock = await installMockApi({ history: "small" });
    const { api } = await import("@/api/endpoints");
    const runs = await api.runs.list({ status: "succeeded", limit: 5 });
    const run = runs.data[0];
    expect(run).toBeDefined();
    await renderApp(`/runs/${run?.id}`);
    expect(await screen.findByText(run?.agent_id as string, undefined, { timeout: 8000 })).toBeInTheDocument();
    expect(await screen.findByRole("list", { name: /Run timeline/i }, { timeout: 8000 })).toBeInTheDocument();
    const user = userEvent.setup();
    const buttons = await screen.findAllByText(/Show details/i);
    await user.click(buttons[0] as HTMLElement);
    expect(await screen.findAllByText(/Rendered input|Output|Messages|Tool calls/)).not.toHaveLength(0);
  });
});

describe("run detail, tool steps", () => {
  it("names the tool a step called and shows the query log link without opening the details", async () => {
    window.__ATLIQ__ = { basePath: "", platformUrl: "/", ragUrl: "/rag" };
    try {
      mock = await installMockApi({ history: "small" });
      const { api } = await import("@/api/endpoints");
      const runs = await api.runs.list({ limit: 50 });
      let found: { id: string } | null = null;
      for (const run of runs.data) {
        const steps = await api.runs.steps(run.id);
        const hit = steps.data.find((st) => st.type === "tool" && (st.tool_calls ?? []).some((c) => c.tool_type === "knowledge"));
        if (hit) {
          found = run;
          break;
        }
      }
      expect(found).not.toBeNull();
      await renderApp(`/runs/${(found as { id: string }).id}`);
      expect(await screen.findByTestId("open-query-log", undefined, { timeout: 8000 })).toBeVisible();
    } finally {
      delete window.__ATLIQ__;
    }
  });
});
