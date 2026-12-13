import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App";
import { apiUrl, setApiBase } from "@/api/client";
import { api } from "@/api/endpoints";
import { defaultSecretName, fetchPipelines, queryLogUrl, suggestSecretName, suggestToolName } from "@/api/rag";
import { getConfig, normalizeBase, platformLink, platformLoginHref, stripBase, withBase } from "@/lib/config";
import { QueryLogLink } from "@/pages/RunDetailPage";
import ToolsPage from "@/pages/ToolsPage";
import { AuthProvider } from "@/app/auth";
import { Layout } from "@/app/Layout";
import { Route, Routes } from "react-router";
import { ToastProvider } from "@atliq/ui";
import { installMockApi } from "@/test/mockFetch";
import type { MockApi } from "@/mock/handler";
import type { ToolCall } from "@/api/types";
import { redirect } from "@/lib/navigate";

vi.mock("@/lib/navigate", () => ({ redirect: vi.fn() }));

const PLATFORM = { basePath: "/builder", platformUrl: "/", platformLoginUrl: "/login", ragUrl: "/rag", ragInternalUrl: "http://rag:8701" };

function setConfig(config: Partial<typeof PLATFORM> | undefined) {
  if (config === undefined) delete window.__ATLIQ__;
  else window.__ATLIQ__ = config;
}

let mock: MockApi | null = null;
beforeEach(() => setConfig(undefined));
afterEach(() => {
  mock?.dispose();
  mock = null;
  setConfig(undefined);
  setApiBase(null);
  window.history.pushState({}, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Stands in for the gateway: logs the browser's URLs, strips /builder, and answers /rag/v1/collections itself. */
async function installGateway(rag: Response | (() => Response) = json({ data: [], next_cursor: null })) {
  const real = await installMockApi({ history: "small" });
  mock = real;
  const seen: { url: string; method: string; headers: Headers }[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const request = new Request(new URL(url, "http://mock.local"), init);
    seen.push({ url, method: request.method, headers: request.headers });
    const path = new URL(url, "http://mock.local").pathname;
    if (path.startsWith("/rag/")) return Promise.resolve(typeof rag === "function" ? rag() : rag.clone());
    const stripped = path.startsWith("/builder/") ? path.slice("/builder".length) : path;
    const target = new Request(new URL(stripped + new URL(url, "http://mock.local").search, "http://mock.local"), init);
    return real.handle(target);
  });
  return seen;
}

describe("configuration injected by the backend", () => {
  it("normalises the base path and ignores anything that is not a plain path", () => {
    expect(normalizeBase("")).toBe("");
    expect(normalizeBase("/")).toBe("");
    expect(normalizeBase("builder/")).toBe("/builder");
    expect(normalizeBase("//evil.example")).toBe("");
    expect(normalizeBase("/a b")).toBe("");
    expect(normalizeBase(undefined)).toBe("");
  });

  it("is empty by default and builds nothing but plain paths", () => {
    expect(getConfig()).toEqual({ basePath: "", platformUrl: "", platformLoginUrl: "", ragUrl: "", ragInternalUrl: "" });
    expect(withBase("/runs")).toBe("/runs");
    expect(stripBase("/runs/run_1")).toBe("/runs/run_1");
    expect(apiUrl("GET /v1/agents")).toBe("/v1/agents");
  });

  it("puts the base path in front of API URLs and removes it from locations", () => {
    setConfig(PLATFORM);
    expect(withBase("/runs")).toBe("/builder/runs");
    expect(withBase("/")).toBe("/builder/");
    expect(stripBase("/builder/runs/run_1")).toBe("/runs/run_1");
    expect(stripBase("/builder")).toBe("/");
    expect(stripBase("/builders")).toBe("/builders");
    expect(apiUrl("GET /v1/agents/{agent_id}", { path: { agent_id: "a" } })).toBe("/builder/v1/agents/a");
    expect(platformLink("/builder/")).toBe("/builder/");
    expect(platformLink("/rag/ui/pipelines")).toBe("/rag/ui/pipelines");
  });

  it("links below the platform origin without doubling the slash", () => {
    setConfig({ ...PLATFORM, platformUrl: "http://localhost:8700/" });
    expect(platformLink("/rag/ui/pipelines")).toBe("http://localhost:8700/rag/ui/pipelines");
  });

  it("builds the platform sign-in link with the prefixed path as next", () => {
    setConfig(PLATFORM);
    expect(platformLoginHref("/builder/runs?status=failed")).toBe("/login?next=%2Fbuilder%2Fruns%3Fstatus%3Dfailed");
    expect(platformLoginHref("//evil.example")).toBe("/login?next=%2F");
  });

  it("sends state-changing calls with the proof of origin and below the base path", async () => {
    setConfig(PLATFORM);
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return json({ name: "k", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" });
    });
    await api.secrets.put("k", "v");
    expect(calls[0]?.url).toBe("/builder/v1/secrets/k");
    expect((calls[0]?.init.headers as Record<string, string>)["X-Requested-By"]).toBeTruthy();
  });

  it("an explicit API base wins over the injected one", () => {
    setConfig(PLATFORM);
    setApiBase("http://api.test/");
    expect(apiUrl("GET /v1/agents")).toBe("http://api.test/v1/agents");
  });
});

describe("the console below a base path", () => {
  it("routes, links and calls everything below /builder, and shows the switcher", async () => {
    setConfig(PLATFORM);
    const seen = await installGateway();
    window.history.pushState({}, "", "/builder/runs");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<App client={client} />);
    const nav = await screen.findByRole("navigation", { name: "Primary" }, { timeout: 8000 });
    expect(within(nav).getByRole("link", { name: "Agents" }).getAttribute("href")).toBe("/builder/agents");
    expect(within(nav).getByRole("link", { name: "Runs" }).getAttribute("href")).toBe("/builder/runs");
    expect(within(nav).getByRole("link", { name: "Runs" })).toHaveAttribute("aria-current", "page");
    // the wordmark goes to the platform home
    expect(screen.getByRole("link", { name: /Atliq AI AgentBuilder, home/i }).getAttribute("href")).toBe("/");
    const switcher = screen.getByTestId("product-switcher");
    const links = within(switcher).getAllByRole("link", { hidden: true });
    expect(links.map((l) => [l.textContent, l.getAttribute("href"), l.getAttribute("aria-current")])).toEqual([
      ["Home", "/", null],
      ["Enterprise RAG", "/rag/ui/pipelines", null],
      ["AgentBuilder", "/builder/", "page"],
    ]);
    // like Enterprise RAG: the control shows the current product, sits right after the wordmark, and is plain links
    expect(within(switcher).getByText("AgentBuilder", { selector: "summary span" })).toBeTruthy();
    expect(switcher.querySelector("summary")?.getAttribute("aria-label")).toBe("Switch product, now in AgentBuilder");
    expect(switcher.closest(".cx-switch-slot")?.previousElementSibling?.className).toContain("au-topbar__brand");
    expect(switcher.querySelector('[role="menu"], [role="menuitemradio"]')).toBeNull();
    expect(within(switcher).getByText("Atliq AI")).toBeTruthy();
    await waitFor(() => expect(seen.some((s) => s.url.startsWith("/builder/v1/runs"))).toBe(true));
    expect(seen.filter((s) => s.url.startsWith("/v1/")).length).toBe(0);
  });

  it("has no switcher and no prefix standalone", async () => {
    mock = await installMockApi({ history: "small" });
    await api.login("admin", "admin");
    window.history.pushState({}, "", "/runs");
    render(<App client={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
    const nav = await screen.findByRole("navigation", { name: "Primary" }, { timeout: 8000 });
    expect(within(nav).getByRole("link", { name: "Runs" }).getAttribute("href")).toBe("/runs");
    expect(screen.queryByTestId("product-switcher")).toBeNull();
    expect(screen.getByRole("link", { name: /Atliq AI AgentBuilder, home/i }).getAttribute("href")).toBe("/agents");
  });

  it("an anonymous browser goes to the platform sign-in and comes back to the same page", async () => {
    setConfig(PLATFORM);
    mock = await installMockApi({ history: "small", requireAuth: true });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, "http://mock.local");
      return mock!.handle(new Request(new URL(path.pathname.replace(/^\/builder/, "") + path.search, "http://mock.local"), init));
    });
    // hint-less browser: the platform cookie is invisible to the page, so the console asks the server
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/builder/runs?status=failed"]} basename="/builder">
          <AuthProvider>
            <Routes>
              <Route element={<Layout />}>
                <Route path="runs" element={<p>runs</p>} />
              </Route>
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(redirect).toHaveBeenCalled(), { timeout: 8000 });
    expect(redirect).toHaveBeenCalledWith("/login?next=%2Fbuilder%2Fruns%3Fstatus%3Dfailed");
    expect(container.textContent).toMatch(/Taking you to the sign-in/);
  });
});

describe("pipeline picker of the knowledge tool form", () => {
  const PIPELINES = { data: [{ name: "handbook", description: null, documents: 3 }, { name: "policies", description: "Policies", documents: 1 }], next_cursor: null };

  async function openForm(path: string) {
    setConfig(PLATFORM);
    const seen = await installGateway(() => json(PIPELINES));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]} basename="/builder">
          <ToastProvider><ToolsPage /></ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return seen;
  }

  it("lists the pipelines of Enterprise RAG and fills the form from a link", async () => {
    const seen = await openForm("/builder/tools?new=knowledge&collection=policies");
    const select = (await screen.findByRole("combobox", { name: "Pipeline" }, { timeout: 8000 })) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("policies"));
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["Choose a pipeline", "handbook · 3 documents", "policies · 1 document"]);
    expect((screen.getByLabelText(/Service URL/) as HTMLInputElement).value).toBe("http://rag:8701");
    expect((screen.getByPlaceholderText("lookup_order") as HTMLInputElement).value).toBe("search_policies");
    expect(screen.getByText(/Suggested name: rag_policies_key/)).toBeInTheDocument();
    expect(seen.some((s) => s.url === "/rag/v1/collections")).toBe(true);
  });

  it("choosing another pipeline sets the collection, the in-network URL and the suggested secret", async () => {
    await openForm("/builder/tools?new=knowledge");
    const user = userEvent.setup();
    const select = (await screen.findByRole("combobox", { name: "Pipeline" }, { timeout: 8000 })) as HTMLSelectElement;
    await user.selectOptions(select, "handbook");
    expect(select.value).toBe("handbook");
    expect((screen.getByLabelText(/Service URL/) as HTMLInputElement).value).toBe("http://rag:8701");
    expect((screen.getByPlaceholderText("lookup_order") as HTMLInputElement).value).toBe("search_handbook");
  });

  it("starts with a secret that exists and lets you create the suggested one without leaving the drawer", async () => {
    setConfig(PLATFORM);
    await installGateway(() => json(PIPELINES));
    await api.secrets.put("rag_key", "k-1");
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/builder/tools?new=knowledge&collection=handbook"]} basename="/builder">
          <ToastProvider><ToolsPage /></ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await screen.findByRole("combobox", { name: "Pipeline" }, { timeout: 8000 });
    const secret = screen.getByRole("combobox", { name: /API key secret/ }) as HTMLSelectElement;
    await waitFor(() => expect(secret.value).toBe("rag_key"));
    await user.click(screen.getByRole("button", { name: "Create a secret here" }));
    const group = screen.getByRole("group", { name: "Create the API key secret" });
    expect((within(group).getByLabelText(/Secret name/) as HTMLInputElement).value).toBe("rag_handbook_key");
    await user.type(within(group).getByLabelText(/Enterprise RAG API key/), "ragk-123");
    await user.click(within(group).getByRole("button", { name: "Store and use" }));
    await waitFor(() => expect((screen.getByRole("combobox", { name: /API key secret/ }) as HTMLSelectElement).value).toBe("rag_handbook_key"));
    expect((await api.secrets.list()).data.map((x) => x.name)).toContain("rag_handbook_key");
  });

  it("picks the default secret: suggested, then rag_key, then the only one", () => {
    expect(defaultSecretName("handbook", ["a", "rag_handbook_key", "rag_key"])).toBe("rag_handbook_key");
    expect(defaultSecretName("handbook", ["a", "rag_key"])).toBe("rag_key");
    expect(defaultSecretName("handbook", ["only"])).toBe("only");
    expect(defaultSecretName("handbook", ["a", "b"])).toBe("");
    expect(defaultSecretName("handbook", [])).toBe("");
  });

  it("says why the pipelines are not listed when Enterprise RAG does not answer", async () => {
    setConfig(PLATFORM);
    await installGateway(() => json({ error: { code: "UNAVAILABLE", message: "down" } }, 503));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/builder/tools?new=knowledge&collection=handbook"]} basename="/builder">
          <ToastProvider><ToolsPage /></ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByLabelText(/^Collection/, undefined, { timeout: 8000 });
    expect(await screen.findByText(/Enterprise RAG did not answer, so the pipelines cannot be listed/)).toBeInTheDocument();
  });

  it("falls back to the free-text fields when Enterprise RAG cannot be reached", async () => {
    setConfig(PLATFORM);
    await installGateway(() => json({ error: { code: "NOT_FOUND", message: "nope" } }, 404));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/builder/tools?new=knowledge&collection=policies"]} basename="/builder">
          <ToastProvider><ToolsPage /></ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const collection = (await screen.findByLabelText(/^Collection/, undefined, { timeout: 8000 })) as HTMLInputElement;
    expect(collection.value).toBe("policies");
    expect(screen.queryByRole("combobox", { name: "Pipeline" })).toBeNull();
  });

  it("standalone: free-text fields and no request to a RAG service", async () => {
    mock = await installMockApi({ history: "small" });
    const spy = vi.fn();
    const mockFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("/rag")) spy(url);
      return mockFetch(input, init);
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/tools?new=knowledge"]}>
          <ToastProvider><ToolsPage /></ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByLabelText(/^Collection/, undefined, { timeout: 8000 })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Pipeline" })).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("reads every page and survives odd answers", async () => {
    const pages = [json({ data: [{ name: "a", documents: 1 }], next_cursor: "c1" }), json({ data: [{ name: "b" }, { id: "no-name" }], next_cursor: null })];
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return pages.shift() as Response;
    });
    expect((await fetchPipelines("/rag")).map((p) => p.name)).toEqual(["a", "b"]);
    expect(urls).toEqual(["/rag/v1/collections", "/rag/v1/collections?cursor=c1"]);
    vi.stubGlobal("fetch", async () => json({ nope: true }));
    expect(await fetchPipelines("/rag")).toEqual([]);
    vi.stubGlobal("fetch", async () => json({}, 401));
    await expect(fetchPipelines("/rag")).rejects.toThrow(/401/);
  });

  it("suggests names that pass the registry's patterns", () => {
    expect(suggestToolName("hr-handbook")).toBe("search_hr-handbook");
    expect(suggestToolName("2024 docs")).toBe("search_docs");
    expect(suggestToolName("")).toBe("");
    expect(suggestSecretName("hr-handbook")).toBe("rag_hr_handbook_key");
    expect(suggestSecretName("")).toBe("rag_key");
  });
});

describe("open in query log", () => {
  const call = (over: Partial<ToolCall>): ToolCall => ({ id: "tc_1", tool_name: "kb", tool_type: "knowledge", args: { query: "refund policy & limits" }, created_at: "2026-01-01T00:00:00Z", ...over });

  async function show(c: ToolCall) {
    vi.stubGlobal("fetch", async () => json({ data: [{ name: "kb", type: "knowledge", config: { collection: "policies" }, created_at: "", updated_at: "" }], next_cursor: null }));
    return render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <QueryLogLink call={c} />
      </QueryClientProvider>,
    );
  }

  it("links a knowledge tool call to the filtered query log of Enterprise RAG", async () => {
    setConfig(PLATFORM);
    await show(call({}));
    const link = await screen.findByRole("link", { name: "Open in query log" });
    await waitFor(() => expect(link.getAttribute("href")).toContain("pipeline=policies"));
    const url = new URL(link.getAttribute("href") ?? "", "http://x");
    expect(url.pathname).toBe("/rag/ui/queries");
    expect(url.searchParams.get("pipeline")).toBe("policies");
    expect(url.searchParams.get("q")).toBe("refund policy & limits");
  });

  it("shows nothing for other tool types or without the platform", async () => {
    setConfig(PLATFORM);
    const { container } = await show(call({ tool_type: "rest" }));
    expect(container.textContent).toBe("");
    setConfig(undefined);
    const again = await show(call({}));
    expect(again.container.textContent).toBe("");
  });

  it("builds the URL from the pieces that are there", () => {
    expect(queryLogUrl("/rag", "", "")).toBe("/rag/ui/queries");
    expect(queryLogUrl("/rag", "kb", "")).toBe("/rag/ui/queries?pipeline=kb");
  });
});
