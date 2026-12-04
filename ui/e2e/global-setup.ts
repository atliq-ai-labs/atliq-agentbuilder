import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const base = process.env.E2E_BASE_URL ?? "http://localhost:8702";
const key = process.env.E2E_API_KEY ?? "ab-dev-key-0001";
const toolsUrl = process.env.E2E_TOOLS_URL ?? "http://localhost:8810";

async function call(method: string, url: string, body: string | undefined, type: string): Promise<number> {
  const response = await fetch(`${base}${url}`, { method, body, headers: { Authorization: `Bearer ${key}`, "Content-Type": type } });
  return response.status;
}

async function ensure(kind: "tools" | "agents", name: string, body: string, type: string): Promise<void> {
  const existing = await fetch(`${base}/v1/${kind}/${name}`, { headers: { Authorization: `Bearer ${key}` } });
  if (existing.ok) return;
  const status = await call("POST", `/v1/${kind}`, body, type);
  if (status !== 201 && status !== 200) throw new Error(`Could not create ${kind}/${name} (${status}). Is the service running at ${base}?`);
}

/** Makes sure the example tools and the approval example agent exist, so the specs can run against a fresh service. */
export default async function globalSetup(): Promise<void> {
  const health = await fetch(`${base}/health`).catch(() => null);
  if (!health?.ok) throw new Error(`The service is not reachable at ${base}. Start it (make dev) and build the console (make ui).`);
  const schema = (props: Record<string, unknown>, required: string[]) => ({ type: "object", properties: props, required, additionalProperties: false });
  await ensure(
    "tools",
    "lookup_order",
    JSON.stringify({ name: "lookup_order", type: "rest", description: "Look up an order: its total and status.", config: { method: "GET", url: `${toolsUrl}/tools/lookup_order` }, input_schema: schema({ order_id: { type: "string" } }, ["order_id"]) }),
    "application/json",
  );
  await ensure(
    "tools",
    "issue_refund",
    JSON.stringify({
      name: "issue_refund",
      type: "rest",
      description: "Refund an amount on an order.",
      config: { method: "POST", url: `${toolsUrl}/tools/issue_refund`, side_effects: "write", idempotent: true, retry: { max_attempts: 3, backoff_s: 0.5, retry_on: ["Http5xx", "Timeout"] } },
      input_schema: schema({ order_id: { type: "string" }, amount: { type: "number" } }, ["order_id", "amount"]),
    }),
    "application/json",
  );
  const yaml = readFileSync(path.resolve(here, "..", "..", "examples", "agents", "approval-demo.yaml"), "utf8");
  await ensure("agents", "approval-demo", yaml, "application/yaml");
}
