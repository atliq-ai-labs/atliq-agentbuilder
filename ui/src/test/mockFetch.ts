import { vi } from "vitest";
import { createMockApi, type MockApi } from "@/mock/handler";
import type { MockOptions } from "@/mock/db";

/** Installs a mock API as the global `fetch` for a test. Call `api.dispose()` and `vi.unstubAllGlobals()` to undo. */
export async function installMockApi(options: MockOptions = {}): Promise<MockApi> {
  const api = createMockApi({ speed: 0, history: "small", ...options });
  await api.ready;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const request = new Request(new URL(url, "http://mock.local"), init);
    return api.handle(request);
  });
  return api;
}
