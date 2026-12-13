import { defineConfig } from "@playwright/test";

// The end-to-end tests drive the installed Microsoft Edge (no browser download) against a running service that
// serves the built console: `make db`, `make dev`, `make ui`, and the example tools and agents (examples/seed.sh).
//   E2E_BASE_URL   the service        default http://localhost:8702
//   E2E_API_KEY    an API key         default ab-dev-key-0001 (see .env.example)
//   E2E_TOOLS_URL  the example tools server as the service sees it, default http://localhost:8810
//
// Base path run (the console below /builder, as behind the platform gateway): start the service with
//   BASE_PATH=/builder PLATFORM_URL=/ PLATFORM_LOGIN_URL=/login RAG_INTERNAL_URL=http://rag:8701
//   PLATFORM_SESSION_KEY=<E2E_PLATFORM_KEY>   (default key below)
// then run with E2E_BASE_PATH=/builder E2E_BASE_URL=http://localhost:8710/builder UPSTREAM=http://127.0.0.1:8702
// (PROXY_PORT changes the proxy port, 8710 by default).
// A local proxy (e2e/base-proxy.mjs, started here) strips the prefix like the gateway does. Without E2E_BASE_PATH
// the specs of that run are skipped and everything above runs against the service at "/".
const withProxy = Boolean(process.env.E2E_BASE_PATH);
const proxyPort = process.env.PROXY_PORT ?? "8710";

export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  webServer: withProxy ? { command: "node e2e/base-proxy.mjs", url: `http://127.0.0.1:${proxyPort}/login`, reuseExistingServer: true, timeout: 20_000 } : undefined,
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:8702",
    channel: "msedge",
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
