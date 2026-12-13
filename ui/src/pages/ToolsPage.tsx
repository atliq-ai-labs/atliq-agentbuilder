import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Badge, Banner, Button, ConfirmDialog, DataTable, Drawer, EmptyState, FormField, Input, JsonViewer, Page, PageHeader, Segmented, Select, Switch, type SwitchProps, Tab, TabList, TabPanel, Tabs, Textarea, useToast, type DataTableColumn } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage, isApiError, type ErrorDetail } from "@/api/errors";
import { qk, useSecrets, useTools } from "@/api/queries";
import { defaultSecretName, suggestSecretName, suggestToolName, useRagPipelines } from "@/api/rag";
import { getConfig } from "@/lib/config";
import type { SecretInfo, Tool, ToolTestResult, ToolType } from "@/api/types";
import { ErrorState, Mono, TableSkeleton, TimeAgo, useDocumentTitle } from "@/components/common";
import { JsonField, KeyValueRows, NumberField, TagInput } from "@/editor/ui/forms";
import { sampleFromSchema } from "@/lib/sample";
import { useUrlParams } from "@/lib/useUrlState";
import { RETRY_KINDS } from "@/spec/catalog";
import { asRecord } from "@/spec/types";

const TYPES: ToolType[] = ["rest", "mcp", "knowledge"];
const TYPE_LABEL: Record<ToolType, string> = { rest: "REST", mcp: "MCP server", knowledge: "Knowledge" };
const TYPE_HINT: Record<ToolType, string> = {
  rest: "Calls an HTTP endpoint with arguments validated against a JSON Schema.",
  mcp: "Connects to an MCP server and exposes its tools, or wraps one of them.",
  knowledge: "Searches a collection of an Atliq Enterprise RAG service.",
};
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SECRET_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const NO_CONTEXT = { steps: [] as { id: string; type: "tool"; outputKeys: string[] }[] };

type Config = Record<string, unknown>;

interface Draft {
  name: string;
  type: ToolType;
  description: string;
  config: Config;
  input_schema: unknown;
}

function target(tool: Tool): string {
  const c = tool.config;
  return String(c.url ?? c.base_url ?? "");
}

function blankDraft(type: ToolType): Draft {
  const config: Config = type === "rest" ? { method: "GET", url: "" } : type === "mcp" ? { url: "" } : { base_url: "", api_key_secret: "", collection: "", top_k: 5 };
  return { name: "", type, description: "", config, input_schema: type === "rest" ? { type: "object", properties: {}, additionalProperties: false } : undefined };
}

/** What the drawer starts from when it is opened by a link: `?new=knowledge&collection=<pipeline>`. */
export interface Prefill {
  type: ToolType;
  collection: string;
}

/** The draft of a new tool; a knowledge tool for a pipeline comes with the in-network service URL and a suggested name. */
export function draftFor(prefill: Prefill, secretNames: string[] = []): Draft {
  const draft = blankDraft(prefill.type);
  if (prefill.type !== "knowledge" || !prefill.collection) return draft;
  const { ragInternalUrl } = getConfig();
  draft.name = suggestToolName(prefill.collection);
  draft.description = `Searches the ${prefill.collection} pipeline of Enterprise RAG.`;
  draft.config = { base_url: ragInternalUrl, api_key_secret: defaultSecretName(prefill.collection, secretNames), collection: prefill.collection, top_k: 5 };
  return draft;
}

// ------------------------------------------------------------------------------------------------ form

function SwitchRow({ description, ...props }: SwitchProps & { description?: string }) {
  return (
    <div className="cx-switchrow">
      <Switch {...props} />
      {description ? <p className="cx-help">{description}</p> : null}
    </div>
  );
}

/** Creates the API key secret of a knowledge tool without leaving the drawer, then selects it. */
function InlineSecret({ name: initial, onStored }: { name: string; onStored: (name: string) => void }) {
  const client = useQueryClient();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(initial);
  const [value, setValue] = useState("");
  useEffect(() => setName(initial), [initial]);
  const valid = SECRET_PATTERN.test(name);
  const put = useMutation({
    mutationFn: () => api.secrets.put(name, value),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: qk.secrets });
      toast({ title: "Secret stored", message: `${name} is encrypted at rest. Its value is not shown again.` });
      onStored(name);
      setValue("");
      setOpen(false);
    },
    onError: (e) => toast({ kind: "error", title: "Could not store the secret", message: errorMessage(e) }),
  });
  if (!open) {
    return (
      <div>
        <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>Create a secret here</Button>
      </div>
    );
  }
  return (
    <div className="cx-inline-secret" role="group" aria-label="Create the API key secret">
      <FormField label="Secret name" error={name && !valid ? "Use letters, digits and _, starting with a letter or _." : undefined}>
        <Input mono value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
      </FormField>
      <FormField label="Enterprise RAG API key" help="Stored encrypted; not shown again.">
        <Input mono type="password" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" />
      </FormField>
      <div className="cx-inline-secret__actions">
        <Button type="button" size="sm" loading={put.isPending} disabled={!valid || !value} onClick={() => put.mutate()}>Store and use</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </div>
  );
}

function ToolForm({ draft, onChange, creating, errors, secrets }: { draft: Draft; onChange: (d: Draft) => void; creating: boolean; errors: Record<string, string>; secrets: SecretInfo[] }) {
  const cfg = draft.config;
  const set = (key: string, value: unknown) => {
    const next = { ...cfg };
    if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) delete next[key];
    else next[key] = value;
    onChange({ ...draft, config: next });
  };
  const ctx = useMemo(() => ({ ...NO_CONTEXT, extra: [{ root: "secrets", keys: secrets.map((s) => s.name) }] }), [secrets]);
  const retry = asRecord(cfg.retry);
  const err = (path: string) => errors[path];
  // Pipelines of Enterprise RAG, when the platform is there; otherwise the free-text fields stay.
  const pipelines = useRagPipelines();
  const { ragInternalUrl } = getConfig();
  const collection = String(cfg.collection ?? "");
  const suggestedSecret = collection ? suggestSecretName(collection) : "";
  const hasSuggested = secrets.some((s) => s.name === suggestedSecret);
  const secretHelp = !secrets.length
    ? `No secrets yet.${suggestedSecret ? ` Suggested name: ${suggestedSecret}.` : ""} Create one below.`
    : suggestedSecret && !hasSuggested && !cfg.api_key_secret
      ? `The secret that holds the service API key. Suggested name: ${suggestedSecret}; create it below.`
      : "The secret that holds the service API key.";
  const needsSecret = !cfg.api_key_secret || !secrets.some((s) => s.name === cfg.api_key_secret) || (!!suggestedSecret && !hasSuggested);
  const pipelinesDown = getConfig().ragUrl !== "" && pipelines.isError;
  // A new knowledge tool starts with a secret that exists (the secrets list may arrive after the drawer opens).
  const secretNames = secrets.map((s) => s.name).join("|");
  useEffect(() => {
    if (!creating || draft.type !== "knowledge" || cfg.api_key_secret) return;
    const fallback = defaultSecretName(collection, secrets.map((s) => s.name));
    if (fallback) onChange({ ...draft, config: { ...cfg, api_key_secret: fallback } });
    // only when the list of secrets or the pipeline changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secretNames, collection, creating, draft.type]);
  const choosePipeline = (name: string) => {
    const next: Config = { ...cfg, collection: name };
    if (!name) delete next.collection;
    if (ragInternalUrl) next.base_url = ragInternalUrl;
    const secret = defaultSecretName(name, secrets.map((s) => s.name));
    if (secret && (!cfg.api_key_secret || secrets.some((s) => s.name === suggestSecretName(name)))) next.api_key_secret = secret;
    onChange({ ...draft, name: creating && !draft.name && name ? suggestToolName(name) : draft.name, config: next });
  };
  const nameError = creating && draft.name && !NAME_PATTERN.test(draft.name) ? "Start with a letter; use letters, digits, - and _ (up to 64)." : err("name");
  return (
    <form className="cx-form" onSubmit={(e) => e.preventDefault()} aria-label="Tool definition">
      {creating ? (
        <>
          <FormField label="Type" help={TYPE_HINT[draft.type]}>
            <Segmented aria-label="Tool type" value={draft.type} onValueChange={(v) => onChange(blankDraft(v as ToolType))} options={TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] }))} />
          </FormField>
          <FormField label="Name" required help="Agents refer to the tool by this name." error={nameError}>
            <Input mono value={draft.name} placeholder="lookup_order" onChange={(e) => onChange({ ...draft, name: e.target.value })} autoComplete="off" />
          </FormField>
        </>
      ) : null}
      <FormField label="Description" help="Shown to the model and in the editor." error={err("description")}>
        <Textarea rows={2} value={draft.description} onChange={(e) => onChange({ ...draft, description: e.target.value })} />
      </FormField>

      {draft.type === "rest" ? (
        <>
          <div className="cx-grid2">
            <FormField label="Method">
              <Select value={String(cfg.method ?? "GET")} onChange={(e) => set("method", e.target.value)}>
                {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </Select>
            </FormField>
            <FormField label="Response path" help="Optional dotted path into the response." error={err("config.response_path")}>
              <Input mono value={String(cfg.response_path ?? "")} onChange={(e) => set("response_path", e.target.value)} />
            </FormField>
          </div>
          <FormField label="URL" required error={err("config.url")} help="May use {{ args.name }} and {{ secrets.name }}.">
            <Input mono value={String(cfg.url ?? "")} placeholder="https://orders.example.com/orders" onChange={(e) => set("url", e.target.value)} />
          </FormField>
          <KeyValueRows label="Headers" value={asRecord(cfg.headers) ?? undefined} onChange={(v) => set("headers", v)} suggestions={ctx} addLabel="Add header" keyLabel="Header" keyHints={["Authorization", "Accept"]} help="Reference secrets as {{ secrets.name }}; values are never shown here once stored." />
        </>
      ) : null}
      {draft.type === "mcp" ? (
        <>
          <FormField label="Server URL" required error={err("config.url")}>
            <Input mono value={String(cfg.url ?? "")} placeholder="https://tools.example.com/mcp" onChange={(e) => set("url", e.target.value)} />
          </FormField>
          <FormField label="Wrap one tool" help="Leave empty to expose every tool of the server (as name.tool). Fill in a tool name to register just that one under this name." error={err("config.tool")}>
            <Input mono value={String(cfg.tool ?? "")} onChange={(e) => set("tool", e.target.value)} />
          </FormField>
          <KeyValueRows label="Headers" value={asRecord(cfg.headers) ?? undefined} onChange={(v) => set("headers", v)} suggestions={ctx} addLabel="Add header" keyLabel="Header" />
        </>
      ) : null}
      {draft.type === "knowledge" ? (
        <>
          <FormField label="Service URL" required error={err("config.base_url")} help={pipelines.isSuccess && ragInternalUrl ? "Where the AgentBuilder service reaches Enterprise RAG (inside the network)." : undefined}>
            <Input mono value={String(cfg.base_url ?? "")} placeholder="https://rag.example.com" onChange={(e) => set("base_url", e.target.value)} />
          </FormField>
          <div className="cx-grid2">
            {pipelines.isSuccess ? (
              <FormField label="Pipeline" required error={err("config.collection")} help={pipelines.data.length ? "The pipelines of Enterprise RAG you can read." : "Enterprise RAG has no pipelines yet."}>
                <Select value={collection} onChange={(e) => choosePipeline(e.target.value)} aria-label="Pipeline">
                  <option value="">Choose a pipeline</option>
                  {collection && !pipelines.data.some((p) => p.name === collection) ? <option value={collection}>{collection} (not listed)</option> : null}
                  {pipelines.data.map((p) => (
                    <option key={p.name} value={p.name}>{p.name}{p.documents !== null ? ` · ${p.documents} document${p.documents === 1 ? "" : "s"}` : ""}</option>
                  ))}
                </Select>
              </FormField>
            ) : (
              <FormField label="Collection" required error={err("config.collection")} help={pipelinesDown ? "Enterprise RAG did not answer, so the pipelines cannot be listed. Type the collection name." : undefined}>
                <Input mono value={collection} onChange={(e) => set("collection", e.target.value)} />
              </FormField>
            )}
            <NumberField label="Results (top k)" value={typeof cfg.top_k === "number" ? cfg.top_k : undefined} min={1} max={100} onChange={(v) => set("top_k", v)} error={err("config.top_k")} />
          </div>
          <FormField label="API key secret" required help={secretHelp} error={err("config.api_key_secret")}>
            <Select value={String(cfg.api_key_secret ?? "")} onChange={(e) => set("api_key_secret", e.target.value)}>
              <option value="">Choose a secret</option>
              {secrets.map((s) => (
                <option key={s.name} value={s.name}>{s.name}</option>
              ))}
            </Select>
          </FormField>
          {needsSecret ? <InlineSecret name={suggestedSecret || "rag_key"} onStored={(n) => set("api_key_secret", n)} /> : null}
          <JsonField label="Filters" value={cfg.filters} onChange={(v) => set("filters", v)} help="Optional metadata filters sent with every search." height={90} />
        </>
      ) : null}

      <fieldset className="cx-checks">
        <legend>Behaviour</legend>
        <div className="cx-grid2">
          <FormField label="Side effects" help="Write tools are never retried without an idempotency key." error={err("config.side_effects")}>
            <Select value={String(cfg.side_effects ?? "")} onChange={(e) => set("side_effects", e.target.value)}>
              <option value="">Default</option>
              <option value="none">None</option>
              <option value="read">Read</option>
              <option value="write">Write</option>
            </Select>
          </FormField>
          <NumberField label="Timeout (seconds)" value={typeof cfg.timeout_s === "number" ? cfg.timeout_s : undefined} min={0.1} max={3600} onChange={(v) => set("timeout_s", v)} error={err("config.timeout_s")} />
        </div>
        <SwitchRow label="Idempotent" description="A repeated call with the same Idempotency-Key has the effect of one." checked={cfg.idempotent === true} onChange={(e) => set("idempotent", e.target.checked ? true : undefined)} />
        {draft.type !== "knowledge" ? (
          <SwitchRow label="Forward principal" description="Sends a signed token naming the run's principal and roles to the service. Needs PRINCIPAL_SIGNING_KEY." checked={cfg.forward_principal === true} onChange={(e) => set("forward_principal", e.target.checked ? true : undefined)} />
        ) : null}
      </fieldset>

      <fieldset className="cx-checks">
        <legend>Retry</legend>
        <SwitchRow label="Retry failed calls" description="Off by default: a failed call fails the step." checked={!!retry} onChange={(e) => set("retry", e.target.checked ? { max_attempts: 3, backoff_s: 0.5, retry_on: [...RETRY_KINDS] } : undefined)} />
        {retry ? (
          <div className="cx-nested">
            <div className="cx-grid2">
              <NumberField label="Attempts" min={1} max={20} value={typeof retry.max_attempts === "number" ? retry.max_attempts : undefined} onChange={(v) => set("retry", { ...retry, max_attempts: v ?? 3 })} />
              <NumberField label="Backoff (seconds)" min={0} value={typeof retry.backoff_s === "number" ? retry.backoff_s : undefined} onChange={(v) => set("retry", { ...retry, backoff_s: v ?? 0.5 })} />
            </div>
            <TagInput label="Retry on" options={RETRY_KINDS} value={Array.isArray(retry.retry_on) ? (retry.retry_on as string[]) : []} onChange={(v) => set("retry", { ...retry, retry_on: v })} help="Other failures, such as a 400, are never retried." />
          </div>
        ) : null}
      </fieldset>

      <fieldset className="cx-checks">
        <legend>Approval policy</legend>
        <SwitchRow
          label="Require approval to call this tool"
          description="Calls that match a rule pause the run until the required roles approve."
          checked={!!cfg.approval}
          onChange={(e) => set("approval", e.target.checked ? { rules: [{ when: "{{ true }}", require: { roles: ["finance_lead"], count: 1, separation_of_duties: true } }], default: "allow" } : undefined)}
        />
        {cfg.approval ? <JsonField label="Policy" value={cfg.approval} onChange={(v) => set("approval", v)} height={170} help="Rules are checked in order; a rule's when template may read tool, args and principal." allowEmpty={false} /> : null}
        {err("config.approval") ? <p className="cx-help" role="alert">! {err("config.approval")}</p> : null}
      </fieldset>

      {draft.type === "rest" ? <JsonField label="Argument schema (JSON Schema)" value={draft.input_schema} onChange={(v) => onChange({ ...draft, input_schema: v })} height={170} help="Calls with arguments that do not match are refused before any request is made." /> : null}
      {err("input_schema") ? <p className="cx-help" role="alert">! {err("input_schema")}</p> : null}
    </form>
  );
}

// ------------------------------------------------------------------------------------------------ test panel

function TestPanel({ tool }: { tool: Tool }) {
  const sample = useMemo(() => sampleFromSchema(tool.input_schema ?? { type: "object" }) ?? {}, [tool.input_schema]);
  const [args, setArgs] = useState<unknown>(sample);
  const discovered = (tool.discovered ?? []).map((d) => String(asRecord(d)?.name ?? "")).filter(Boolean);
  const needsTool = tool.type === "mcp" && !tool.config.tool;
  const [which, setWhich] = useState(discovered[0] ?? "");
  const [result, setResult] = useState<ToolTestResult | null>(null);
  const run = useMutation({
    mutationFn: () => api.tools.test(tool.name, (asRecord(args) ?? {}) as Record<string, unknown>, needsTool ? which || null : null),
    onSuccess: setResult,
  });
  return (
    <div className="cx-form" data-testid="tool-test">
      <p className="cx-help">Calls <Mono>{tool.name}</Mono> once with the arguments below. Write tools really run, so use test data.</p>
      {needsTool ? (
        <FormField label="MCP tool" help="This server is registered without a single tool, so choose which one to call." required>
          <Select value={which} onChange={(e) => setWhich(e.target.value)}>
            <option value="">Choose a tool</option>
            {discovered.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </Select>
        </FormField>
      ) : null}
      <JsonField label="Arguments" value={args} onChange={(v) => setArgs(v ?? {})} height={150} allowEmpty={false} ariaLabel="Test arguments" />
      <div className="cx-row">
        <Button onClick={() => run.mutate()} loading={run.isPending} disabled={needsTool && !which}>Call tool</Button>
      </div>
      {run.isError ? <Banner variant="alert" title="The call could not be made">{errorMessage(run.error)}</Banner> : null}
      {result ? (
        <div className="cx-tester__result" role="status" data-testid="tool-test-result">
          <p className="cx-tester__verdict">
            <strong>{result.ok ? "✓ Succeeded" : "✕ Failed"}</strong> in {result.latency_ms} ms{result.attempts && result.attempts > 1 ? `, ${result.attempts} attempts` : ""}.
          </p>
          {result.error ? <p className="cx-help">{result.error}</p> : null}
          {result.result !== undefined && result.result !== null ? <JsonViewer value={result.result} defaultExpandedDepth={2} /> : null}
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ drawer

function ToolDrawer({ open, onClose, tool, secrets, prefill }: { open: boolean; onClose: () => void; tool: Tool | null; secrets: SecretInfo[]; prefill?: Prefill }) {
  const creating = !tool;
  const secretNames = secrets.map((s) => s.name);
  const client = useQueryClient();
  const { toast } = useToast();
  const [draft, setDraft] = useState<Draft>(() => blankDraft("rest"));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<string | null>(null);
  const [tab, setTab] = useState("configure");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (!open) return;
    setErrors({});
    setBanner(null);
    setTab("configure");
    setSubmitted(false);
    setDraft(tool ? { name: tool.name, type: tool.type, description: tool.description ?? "", config: JSON.parse(JSON.stringify(tool.config)) as Config, input_schema: tool.input_schema ?? undefined } : draftFor(prefill ?? { type: "rest", collection: "" }, secretNames));
    // the draft is rebuilt when the drawer opens (or its target changes), not whenever the secrets list refreshes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tool, prefill?.type, prefill?.collection]);

  const intoErrors = (details: ErrorDetail[]) => {
    const map: Record<string, string> = {};
    for (const d of details) map[d.path.replace(/\[\d+\]/g, "")] = d.message;
    setErrors(map);
  };

  const save = useMutation({
    mutationFn: () => {
      const body = { description: draft.description || null, config: draft.config, input_schema: draft.type === "rest" ? ((draft.input_schema as Record<string, unknown> | undefined) ?? null) : null };
      return tool ? api.tools.update(tool.name, body) : api.tools.create({ ...body, name: draft.name, type: draft.type });
    },
    onSuccess: (saved) => {
      void client.invalidateQueries({ queryKey: qk.tools });
      toast({ title: tool ? "Tool saved" : "Tool created", message: saved.type === "mcp" ? `${saved.name} is registered; ${(saved.discovered ?? []).length} tool${(saved.discovered ?? []).length === 1 ? "" : "s"} discovered.` : `${saved.name} is ready to use in agents.` });
      onClose();
    },
    onError: (e) => {
      if (isApiError(e) && e.details.length) intoErrors(e.details);
      setBanner(errorMessage(e));
    },
  });
  const remove = useMutation({
    mutationFn: () => api.tools.remove((tool as Tool).name),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: qk.tools });
      toast({ title: "Tool deleted", message: `${tool?.name} is removed. Agents that listed it will fail validation until it is registered again.` });
      onClose();
    },
    onError: (e) => toast({ kind: "error", title: "Could not delete the tool", message: errorMessage(e) }),
  });
  const refresh = useMutation({
    mutationFn: () => api.tools.refresh((tool as Tool).name),
    onSuccess: (t) => {
      void client.invalidateQueries({ queryKey: qk.tools });
      toast({ title: "Refreshed", message: `${(t.discovered ?? []).length} tool${(t.discovered ?? []).length === 1 ? "" : "s"} on the server.` });
    },
    onError: (e) => toast({ kind: "error", title: "Could not reach the server", message: errorMessage(e) }),
  });

  const nameOk = !creating || NAME_PATTERN.test(draft.name);
  const submit = () => {
    setSubmitted(true);
    setErrors({});
    setBanner(null);
    if (!nameOk) return;
    save.mutate();
  };

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        eyebrow={creating ? "New tool" : TYPE_LABEL[tool.type]}
        title={creating ? "Register a tool" : tool.name}
        size="lg"
        footer={
          tab === "configure" ? (
            <>
              {!creating ? (
                <Button variant="danger" onClick={() => setConfirmDelete(true)} className="cx-end-left">
                  Delete…
                </Button>
              ) : null}
              <Button variant="ghost" onClick={onClose}>Cancel</Button>
              <Button onClick={submit} loading={save.isPending}>{creating ? "Create tool" : "Save tool"}</Button>
            </>
          ) : (
            <Button variant="ghost" onClick={onClose}>Close</Button>
          )
        }
      >
        {banner ? <Banner variant="alert" title="Not saved" onDismiss={() => setBanner(null)} className="cx-block">{banner}</Banner> : null}
        {submitted && !nameOk ? <Banner variant="alert" title="Check the name" className="cx-block">Start with a letter; use letters, digits, - and _.</Banner> : null}
        {creating ? (
          <ToolForm draft={draft} onChange={setDraft} creating errors={errors} secrets={secrets} />
        ) : (
          <Tabs value={tab} onValueChange={setTab}>
            <TabList>
              <Tab value="configure">Configure</Tab>
              <Tab value="test">Test</Tab>
              {tool.type === "mcp" ? <Tab value="discovered" count={(tool.discovered ?? []).length}>Discovered</Tab> : null}
            </TabList>
            <TabPanel value="configure" className="cx-tabbody">
              <ToolForm draft={draft} onChange={setDraft} creating={false} errors={errors} secrets={secrets} />
            </TabPanel>
            <TabPanel value="test" className="cx-tabbody">
              <TestPanel tool={tool} />
            </TabPanel>
            {tool.type === "mcp" ? (
              <TabPanel value="discovered" className="cx-tabbody">
                <div className="cx-row">
                  <Button variant="secondary" size="sm" onClick={() => refresh.mutate()} loading={refresh.isPending}>Refresh from the server</Button>
                  <span className="cx-help">Lists the tools the server offers now.</span>
                </div>
                {(tool.discovered ?? []).length ? (
                  <ul className="cx-decisions">
                    {(tool.discovered ?? []).map((d, i) => (
                      <li key={i}>
                        <Mono>{String(asRecord(d)?.name ?? "")}</Mono> <span className="au-muted">{String(asRecord(d)?.description ?? "")}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyState compact title="Nothing discovered" description="Refresh to ask the server which tools it offers." />
                )}
              </TabPanel>
            ) : null}
          </Tabs>
        )}
      </Drawer>
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete ${tool?.name ?? "tool"}?`}
        description="Agents that list this tool stop validating until it is registered again. Past runs keep their history."
        confirmLabel="Delete tool"
        confirmName={tool?.name}
        onConfirm={() => {
          setConfirmDelete(false);
          remove.mutate();
        }}
      />
    </>
  );
}

// ------------------------------------------------------------------------------------------------ secrets

function SecretsPanel() {
  const secrets = useSecrets();
  const client = useQueryClient();
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [deleting, setDeleting] = useState<SecretInfo | null>(null);
  const exists = (secrets.data ?? []).some((s) => s.name === name);
  const nameError = name && !SECRET_PATTERN.test(name) ? "Use letters, digits and _, starting with a letter or _." : undefined;
  const put = useMutation({
    mutationFn: () => api.secrets.put(name, value),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: qk.secrets });
      toast({ title: exists ? "Secret replaced" : "Secret stored", message: `${name} is encrypted at rest. Its value is not shown again.` });
      setName("");
      setValue("");
    },
    onError: (e) => toast({ kind: "error", title: "Could not store the secret", message: errorMessage(e) }),
  });
  const del = useMutation({
    mutationFn: (s: SecretInfo) => api.secrets.remove(s.name),
    onSuccess: (_d, s) => {
      void client.invalidateQueries({ queryKey: qk.secrets });
      toast({ title: "Secret deleted", message: `${s.name} is gone. Tools that reference it will fail until it is set again.` });
    },
    onError: (e) => toast({ kind: "error", title: "Could not delete the secret", message: errorMessage(e) }),
  });
  const columns: DataTableColumn<SecretInfo>[] = [
    { key: "name", header: "Name", mono: true, sortable: true, accessor: (s) => s.name, cell: (s) => <strong>{s.name}</strong> },
    { key: "value", header: "Value", cell: () => <span className="au-muted" aria-label="Hidden">•••••••• write-only</span> },
    { key: "updated", header: "Updated", sortable: true, accessor: (s) => Date.parse(s.updated_at), cell: (s) => <TimeAgo value={s.updated_at} className="au-muted" /> },
  ];
  return (
    <div className="cx-secrets">
      <form
        className="cx-form cx-secrets__form"
        onSubmit={(e) => {
          e.preventDefault();
          if (name && value && !nameError) put.mutate();
        }}
        aria-label="Set a secret"
      >
        <h3 className="cx-subhead">Set a secret</h3>
        <FormField label="Name" error={nameError} help={exists ? "A secret with this name exists. Saving replaces its value." : "Referenced in tools as {{ secrets.name }}."}>
          <Input mono value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" placeholder="rag_key" />
        </FormField>
        <FormField label="Value" help="Write-only: stored encrypted, never returned by the API or exported.">
          <Input type="password" mono value={value} onChange={(e) => setValue(e.target.value)} autoComplete="new-password" />
        </FormField>
        <div className="cx-row">
          <Button type="submit" loading={put.isPending} disabled={!name || !value || !!nameError}>{exists ? "Replace secret" : "Store secret"}</Button>
        </div>
      </form>
      <div className="cx-secrets__list">
        {secrets.isError ? (
          <ErrorState error={secrets.error} onRetry={() => void secrets.refetch()} />
        ) : secrets.isPending ? (
          <TableSkeleton rows={3} label="Loading secrets" />
        ) : (secrets.data ?? []).length === 0 ? (
          <EmptyState compact title="No secrets yet" description="Store API keys and tokens here, then reference them from tools as {{ secrets.name }}." />
        ) : (
          <DataTable aria-label="Secrets" columns={columns} rows={secrets.data ?? []} rowKey={(s) => s.name} rowLabel={(s) => s.name} actions={(s) => <Button size="sm" variant="ghost" onClick={() => setDeleting(s)} aria-label={`Delete secret ${s.name}`}>Delete…</Button>} />
        )}
      </div>
      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete secret ${deleting?.name ?? ""}?`}
        description="Tools that reference it fail until a value is set again. The value cannot be recovered."
        confirmLabel="Delete secret"
        confirmName={deleting?.name}
        onConfirm={() => {
          if (deleting) del.mutate(deleting);
          setDeleting(null);
        }}
      />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ page

export default function ToolsPage() {
  useDocumentTitle("Tools");
  const tools = useTools();
  const secrets = useSecrets();
  const [params, setParams] = useUrlParams({ tab: "tools", type: "all", tool: "", new: "", collection: "" });
  const rows = useMemo(() => (tools.data ?? []).filter((t) => params.type === "all" || t.type === params.type), [tools.data, params.type]);
  const open = tools.data?.find((t) => t.name === params.tool) ?? null;
  const drawerOpen = !!open || params.new !== "";
  const prefill = useMemo<Prefill>(() => ({ type: (TYPES as string[]).includes(params.new) ? (params.new as ToolType) : "rest", collection: params.collection }), [params.new, params.collection]);

  const columns: DataTableColumn<Tool>[] = [
    { key: "name", header: "Tool", sortable: true, accessor: (t) => t.name, cell: (t) => <span className="cx-cell-stack"><strong className="cx-mono">{t.name}</strong><span className="cx-cell-sub">{t.description ?? ""}</span></span> },
    { key: "type", header: "Type", sortable: true, accessor: (t) => t.type, cell: (t) => <Badge variant="outline">{TYPE_LABEL[t.type]}</Badge> },
    { key: "target", header: "Target", mono: true, wrap: true, accessor: (t) => target(t), cell: (t) => <Mono className="cx-wrap">{target(t) || "-"}</Mono> },
    {
      key: "flags",
      header: "Behaviour",
      accessor: (t) => String(t.config.side_effects ?? ""),
      cell: (t) => (
        <span className="cx-row">
          {t.config.side_effects ? <Badge variant="neutral">{String(t.config.side_effects)}</Badge> : null}
          {t.config.approval ? <Badge variant="outline">approval</Badge> : null}
          {t.config.forward_principal ? <Badge variant="outline">principal</Badge> : null}
          {t.type === "mcp" ? <span className="au-muted cx-count">{(t.discovered ?? []).length} discovered</span> : null}
        </span>
      ),
    },
    { key: "updated", header: "Updated", sortable: true, accessor: (t) => Date.parse(t.updated_at), cell: (t) => <TimeAgo value={t.updated_at} className="au-muted" /> },
  ];

  return (
    <Page>
      <PageHeader eyebrow="05 — Tools" title="Tools" description="What agents can call: REST endpoints, MCP servers and knowledge collections. Secrets live next to them and are write-only." actions={<Button arrow onClick={() => setParams({ new: "1", tool: "" })}>New tool</Button>} />
      <Tabs value={params.tab} onValueChange={(v) => setParams({ tab: v })}>
        <TabList>
          <Tab value="tools" count={tools.data?.length}>Tools</Tab>
          <Tab value="secrets" count={secrets.data?.length}>Secrets</Tab>
        </TabList>
        <TabPanel value="tools">
          <div className="cx-filterbar">
            <Segmented aria-label="Type" size="sm" value={params.type} onValueChange={(v) => setParams({ type: v })} options={[{ value: "all", label: "All" }, ...TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] }))]} />
            <span className="cx-filterbar__count au-muted" aria-live="polite">{tools.isPending ? "" : `${rows.length} of ${tools.data?.length ?? 0}`}</span>
          </div>
          {tools.isError ? (
            <ErrorState error={tools.error} onRetry={() => void tools.refetch()} title="Tools could not be loaded" />
          ) : tools.isPending ? (
            <TableSkeleton label="Loading tools" />
          ) : (tools.data ?? []).length === 0 ? (
            <EmptyState
              eyebrow="Fig. 1. Empty"
              title="No tools yet"
              description="Register a REST endpoint, an MCP server or a knowledge collection, then list it in an agent."
              actions={<Button onClick={() => setParams({ new: "1" })}>Register a tool</Button>}
            />
          ) : rows.length === 0 ? (
            <EmptyState compact title="No tools of this type" description="Choose another type or register one." actions={<Button variant="secondary" onClick={() => setParams({ type: "all" })}>Show all</Button>} />
          ) : (
            <DataTable aria-label="Tools" columns={columns} rows={rows} rowKey={(t) => t.name} rowLabel={(t) => t.name} onRowClick={(t) => setParams({ tool: t.name, new: "" })} defaultSort={{ key: "name", direction: "ascending" }} />
          )}
        </TabPanel>
        <TabPanel value="secrets">
          <SecretsPanel />
        </TabPanel>
      </Tabs>
      <ToolDrawer open={drawerOpen} onClose={() => setParams({ tool: "", new: "", collection: "" })} tool={open} secrets={secrets.data ?? []} prefill={prefill} />
    </Page>
  );
}
