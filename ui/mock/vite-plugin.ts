import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import { createMockApi } from "../src/mock/handler";

export interface MockPluginOptions {
  /** URL prefixes served by the mock (everything else goes to Vite). */
  paths: string[];
  /** Scripted step delay multiplier (env MOCK_SPEED overrides). */
  speed?: number;
}

async function toRequest(req: IncomingMessage): Promise<Request> {
  const origin = `http://${req.headers.host ?? "localhost"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else if (v !== undefined) headers.set(k, v);
  }
  const method = (req.method ?? "GET").toUpperCase();
  const controller = new AbortController();
  req.on("close", () => controller.abort());
  let body: Buffer | undefined;
  if (!["GET", "HEAD"].includes(method)) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    body = Buffer.concat(chunks);
  }
  return new Request(new URL(req.url ?? "/", origin), { method, headers, body: body && body.length ? new Uint8Array(body) : undefined, signal: controller.signal });
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") res.setHeader("Set-Cookie", [value]);
    else res.setHeader(key, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  res.flushHeaders();
  const reader = response.body.getReader();
  res.on("close", () => void reader.cancel().catch(() => undefined));
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch {
    /* the client went away */
  }
  res.end();
}

/** Serves the in-memory mock API from the Vite dev and preview servers. */
export function mockApiPlugin(options: MockPluginOptions): Plugin {
  const speed = Number(process.env.MOCK_SPEED ?? options.speed ?? 1);
  const api = createMockApi({ requireAuth: true, speed, bulkAgents: Number(process.env.MOCK_BULK_AGENTS ?? 0) });
  const middleware: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url ?? "";
    if (!options.paths.some((p) => url === p || url.startsWith(`${p}/`) || url.startsWith(`${p}?`))) return next();
    void toRequest(req)
      .then((request) => api.handle(request))
      .then((response) => send(res, response))
      .catch((error: unknown) => {
        res.statusCode = 500;
        res.end(String(error));
      });
  };
  return {
    name: "atliq-mock-api",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}
