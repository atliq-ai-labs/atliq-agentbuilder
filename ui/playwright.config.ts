import { defineConfig } from "@playwright/test";

// The end-to-end tests drive the installed Microsoft Edge (no browser download) against a running service that
// serves the built console: `make db`, `make dev`, `make ui`, and the example tools and agents (examples/seed.sh).
//   E2E_BASE_URL   the service        default http://localhost:8702
//   E2E_API_KEY    an API key         default ab-dev-key-0001 (see .env.example)
//   E2E_TOOLS_URL  the example tools server as the service sees it, default http://localhost:8810
export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:8702",
    channel: "msedge",
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
