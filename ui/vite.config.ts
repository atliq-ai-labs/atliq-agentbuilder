import path from "node:path";
import react from "@vitejs/plugin-react";
import { loadEnv, type ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";
import { mockApiPlugin } from "./mock/vite-plugin";

const API_PATHS = ["/v1", "/auth", "/health", "/docs", "/openapi.json"];

// `npm run dev` proxies the API to a running backend (AB_BACKEND, default http://localhost:8702).
// `npm run dev:mock` (mode "mock") serves an in-memory mock API from the dev server instead.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const backend = env.AB_BACKEND || "http://localhost:8702";
  const useMock = mode === "mock";
  const proxy: Record<string, ProxyOptions> = {};
  if (!useMock) {
    for (const p of API_PATHS) proxy[p] = { target: backend, changeOrigin: false, ws: false };
  }
  return {
    base: "/",
    plugins: [react(), ...(useMock ? [mockApiPlugin({ paths: API_PATHS })] : [])],
    resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
    // ../docs is read by the About page (known limitations)
    server: { port: 5173, strictPort: false, proxy, fs: { allow: [".."] } },
    preview: { port: 4173 },
    // One build serves the console at "/" and below a base path (/builder): the backend rewrites the root-relative URLs of
    // index.html and injects window.__ATLIQ__ = {basePath, ...}; scripts add that base at run time, styles use relative URLs.
    experimental: {
      renderBuiltUrl(filename, { hostType }) {
        if (hostType === "js") return { runtime: `((window.__ATLIQ__&&window.__ATLIQ__.basePath)||"")+${JSON.stringify(`/${filename}`)}` };
        if (hostType === "css") return { relative: true };
        return undefined;
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      sourcemap: false,
      chunkSizeWarningLimit: 900,
    },
    test: {
      environment: "jsdom",
      globals: false,
      setupFiles: ["./src/test/setup.ts"],
      include: ["src/**/*.test.{ts,tsx}"],
      css: false,
      restoreMocks: true,
      testTimeout: 15000,
    },
  };
});
