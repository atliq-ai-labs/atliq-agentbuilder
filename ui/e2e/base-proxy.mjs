// A small stand-in for the platform gateway, used by the base path end-to-end run.
//
//   /builder/...        goes to the AgentBuilder service with the /builder prefix stripped (as the gateway does),
//                       with X-Forwarded-* set and any client-supplied X-Forwarded-* / X-Atliq-* removed
//   /rag/v1/collections a fixed list of pipelines (there is no Enterprise RAG in this run)
//   /login, /logout     a stub of the platform pages: enough to show where an anonymous browser lands
//
// PROXY_PORT (default 8710), UPSTREAM (default http://127.0.0.1:8702), PROXY_PREFIX (default /builder).
import http from "node:http";

const port = Number(process.env.PROXY_PORT ?? 8710);
const upstream = new URL(process.env.UPSTREAM ?? "http://127.0.0.1:8702");
const prefix = process.env.PROXY_PREFIX ?? "/builder";

const PIPELINES = {
  data: [
    { name: "handbook", description: "Employee handbook", documents: 3 },
    { name: "policies", description: "Refund and returns policies", documents: 12 },
  ],
  next_cursor: null,
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://proxy.local");
  if (url.pathname === "/rag/v1/collections") {
    return send(res, 200, JSON.stringify(PIPELINES), { "Content-Type": "application/json" });
  }
  if (url.pathname === "/login") return send(res, 200, "<!doctype html><title>Sign in</title><h1>Platform sign-in</h1>");
  if (url.pathname === "/logout") {
    if (req.method !== "POST") return send(res, 303, "", { Location: "/" });
    const clear = "atliq_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax";
    return send(res, 303, "", { Location: "/login", "Set-Cookie": clear });
  }
  if (url.pathname === prefix) return send(res, 308, "", { Location: `${prefix}/` });
  if (!url.pathname.startsWith(`${prefix}/`)) return send(res, 404, "not found", { "Content-Type": "text/plain" });

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (/^(x-forwarded-|x-atliq-|forwarded$|x-real-ip$)/i.test(name)) continue;
    headers[name] = value;
  }
  headers["x-forwarded-host"] = req.headers.host ?? "";
  headers["x-forwarded-proto"] = "http";
  headers["x-forwarded-for"] = req.socket.remoteAddress ?? "";
  headers["x-forwarded-prefix"] = prefix;
  const path = url.pathname.slice(prefix.length) + url.search;
  const upstreamReq = http.request({ host: upstream.hostname, port: upstream.port, method: req.method, path, headers }, (up) => {
    res.writeHead(up.statusCode ?? 502, up.headers);
    up.pipe(res); // streamed as it comes: server-sent events are not buffered
  });
  upstreamReq.on("error", () => send(res, 502, "bad gateway", { "Content-Type": "text/plain" }));
  res.on("close", () => upstreamReq.destroy());
  req.pipe(upstreamReq);
});

server.listen(port, "127.0.0.1", () => console.log(`base path proxy on http://127.0.0.1:${port}${prefix}/ -> ${upstream.origin}`));
