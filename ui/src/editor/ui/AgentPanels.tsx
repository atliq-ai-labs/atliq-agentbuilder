import { useMemo } from "react";
import { Badge, Banner, Button, Checkbox, FormField, IconButton, Input, Select, Switch } from "@atliq/ui";
import { BUDGET_WINDOWS, GUARDRAIL_CATALOG, guardrailInfo, PLACEMENT_HINTS, PLACEMENT_LABELS, type GuardrailField } from "../../spec/catalog";
import { asRecord, GUARDRAIL_PLACEMENTS, type BudgetSpec, type GuardrailPlacement, type GuardrailRef, type PolicySpec, type WindowSpec } from "../../spec/types";
import { setPath } from "../yamlOps";
import { useEditor } from "../context";
import { JsonField, NumberField, TagInput } from "./forms";
import { PolicyEditor } from "./PolicyEditor";
import { TemplateField } from "./TemplateField";

type Path = (string | number)[];

function useSpecEditing() {
  const ed = useEditor();
  const spec = asRecord(asRecord(ed.json)?.spec) ?? {};
  const set = (path: Path, value: unknown, coalesce?: string) => ed.edit((t) => setPath(t, path, value), coalesce ? { coalesce } : undefined);
  const setSpec = (path: Path, value: unknown, coalesce?: string) => set(["spec", ...path], value, coalesce ? `spec:${coalesce}` : undefined);
  return { ed, spec, set, setSpec };
}

// ------------------------------------------------------------------------------------------------ the agent

/** Agent-level settings: shown in the Properties tab when no step is selected. */
export function AgentSettings() {
  const { ed, spec, set, setSpec } = useSpecEditing();
  const meta = asRecord(asRecord(ed.json)?.metadata) ?? {};
  const tools = Array.isArray(spec.tools) ? spec.tools.filter((t): t is string => typeof t === "string") : [];
  const suggestions = ed.suggestContext(null);
  const known = new Set(ed.tools.map((t) => t.name));
  const unknownTools = tools.filter((t) => !known.has(t) && !t.startsWith("mcp://"));
  const toggleTool = (name: string, on: boolean) => {
    const next = on ? [...tools, name] : tools.filter((t) => t !== name);
    setSpec(["tools"], next);
  };
  return (
    <div className="cx-stepform" data-testid="form-agent">
      <div className="cx-stepform__head">
        <Badge variant="solid">Agent</Badge>
        <span className="cx-mono cx-truncate">{String(meta.id ?? "")}</span>
      </div>
      <p className="cx-help">Select a step on the canvas to edit it. These settings apply to the whole agent.</p>
      <FormField label="Name" required>
        <Input value={String(meta.name ?? "")} disabled={ed.readOnly} onChange={(e) => set(["metadata", "name"], e.target.value, "meta:name")} />
      </FormField>
      <FormField label="Id" help="Fixed after creation.">
        <Input mono value={String(meta.id ?? "")} disabled readOnly />
      </FormField>
      <FormField label="Description">
        <Input value={String(meta.description ?? "")} disabled={ed.readOnly} onChange={(e) => set(["metadata", "description"], e.target.value || undefined, "meta:description")} />
      </FormField>
      <FormField label="Default model">
        <Select value={String(spec.model ?? "default")} disabled={ed.readOnly} onChange={(e) => setSpec(["model"], e.target.value)}>
          {spec.model && !ed.models.some((m) => m.alias === spec.model) ? <option value={String(spec.model)}>{String(spec.model)} (unknown alias)</option> : null}
          {ed.models.map((m) => (
            <option key={m.alias} value={m.alias}>
              {m.alias}
              {m.model ? ` · ${m.model}` : ""}
            </option>
          ))}
        </Select>
      </FormField>
      <TemplateField label="Instructions" multiline rows={6} value={typeof spec.instructions === "string" ? spec.instructions : ""} suggestions={suggestions} onChange={(v) => setSpec(["instructions"], v || undefined, "instructions")} help="The system prompt shared by every model step." />
      <JsonField label="Input schema" value={spec.input_schema} onChange={(v) => setSpec(["input_schema"], v)} height={160} help="A JSON Schema for the run input. Test runs generate a sample from it." ariaLabel="Input schema" />
      <fieldset className="cx-checks">
        <legend className="au-label">Tools</legend>
        {ed.tools.length === 0 ? <p className="cx-help">No tools are registered yet. Add some on the Tools page.</p> : null}
        {ed.tools.map((t) => (
          <Checkbox key={t.id} label={<span className="cx-mono">{t.name}</span>} description={`${t.type}${t.description ? ` · ${t.description}` : ""}`} checked={tools.includes(t.name)} disabled={ed.readOnly} onChange={(e) => toggleTool(t.name, e.target.checked)} />
        ))}
        {unknownTools.map((t) => (
          <Checkbox key={t} label={<span className="cx-mono">{t}</span>} description="Not registered. Register it on the Tools page or remove it." checked invalid onChange={(e) => toggleTool(t, e.target.checked)} />
        ))}
      </fieldset>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ guardrails

function GuardrailFieldInput({ field, config, onChange }: { field: GuardrailField; config: Record<string, unknown>; onChange: (key: string, value: unknown) => void }) {
  const value = config[field.key];
  switch (field.kind) {
    case "select":
      return (
        <FormField label={field.label} help={field.help}>
          <Select value={String(value ?? field.default ?? "")} onChange={(e) => onChange(field.key, e.target.value === field.default ? undefined : e.target.value)}>
            {field.options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </Select>
        </FormField>
      );
    case "number":
      return <NumberField label={field.label} help={field.help} value={typeof value === "number" ? value : undefined} min={field.min} max={field.max} step={field.step} placeholder={field.default !== undefined ? String(field.default) : undefined} onChange={(v) => onChange(field.key, v)} />;
    case "text":
      return (
        <FormField label={field.label} help={field.help}>
          <Input mono value={typeof value === "string" ? value : ""} placeholder={field.placeholder} onChange={(e) => onChange(field.key, e.target.value || undefined)} />
        </FormField>
      );
    case "list":
      return <TagInput label={field.label} help={field.help} value={Array.isArray(value) ? (value as string[]) : []} options={field.options} placeholder={field.placeholder} onChange={(v) => onChange(field.key, v.length ? v : undefined)} />;
    case "switch":
      return <Switch label={field.label} checked={value === undefined ? !!field.default : !!value} onChange={(e) => onChange(field.key, e.target.checked === !!field.default ? undefined : e.target.checked)} />;
    case "json":
      return <JsonField label={field.label} help={field.help} value={value} height={100} onChange={(v) => onChange(field.key, v)} />;
  }
}

export function GuardrailsPanel() {
  const { ed, spec } = useSpecEditing();
  const guardrails = asRecord(spec.guardrails) ?? {};
  const budgetUsesModel = (name: string) => guardrailInfo(name)?.usesModel;
  return (
    <div className="cx-stepform" data-testid="panel-guardrails">
      <p className="cx-help">Guardrails check what goes in and out of the agent. They reduce risk; they do not remove it. Keep least-privilege tools and approval policies in place.</p>
      {GUARDRAIL_PLACEMENTS.map((placement) => {
        const list = Array.isArray(guardrails[placement]) ? (guardrails[placement] as GuardrailRef[]) : [];
        const base: Path = ["spec", "guardrails", placement];
        const available = GUARDRAIL_CATALOG.filter((g) => g.placements.includes(placement as GuardrailPlacement) && !list.some((x) => x.name === g.name));
        return (
          <section key={placement} className="cx-gr" aria-label={PLACEMENT_LABELS[placement]}>
            <header className="cx-gr__head">
              <h4 className="cx-subhead">{PLACEMENT_LABELS[placement]}</h4>
              <span className="au-muted cx-count">{list.length}</span>
            </header>
            <p className="cx-help">{PLACEMENT_HINTS[placement]}</p>
            {list.map((g, i) => {
              const info = guardrailInfo(g.name);
              const config = asRecord(g.config) ?? {};
              return (
                <div key={`${g.name}-${i}`} className="cx-gr__item">
                  <div className="cx-gr__title">
                    <strong>{info?.label ?? g.name}</strong>
                    <span className="cx-mono au-muted">{g.name}</span>
                    {budgetUsesModel(g.name) || (g.name === "prompt_injection" && config.mode === "llm") ? <Badge>uses a model</Badge> : null}
                    <span className="cx-grow" />
                    <IconButton icon="cross" size="sm" variant="ghost" aria-label={`Remove ${info?.label ?? g.name} from ${PLACEMENT_LABELS[placement]}`} onClick={() => ed.edit((t) => setPath(t, base, list.length === 1 ? undefined : list.filter((_x, j) => j !== i)))} />
                  </div>
                  {info?.description ? <p className="cx-help">{info.description}</p> : null}
                  {!info ? <Banner variant="alert">Unknown guardrail. The service rejects it on save.</Banner> : null}
                  {info?.fields.map((field) => (
                    <GuardrailFieldInput
                      key={field.key}
                      field={field}
                      config={config}
                      onChange={(key, value) => ed.edit((t) => setPath(t, [...base, i, "config", key], value), { coalesce: `gr:${placement}:${i}:${key}` })}
                    />
                  ))}
                </div>
              );
            })}
            <FormField label={`Add to ${PLACEMENT_LABELS[placement].toLowerCase()}`} hideLabel>
              <Select
                aria-label={`Add a guardrail to ${PLACEMENT_LABELS[placement]}`}
                value=""
                disabled={ed.readOnly || available.length === 0}
                onChange={(e) => {
                  if (e.target.value) ed.edit((t) => setPath(t, [...base, list.length], { name: e.target.value }));
                }}
              >
                <option value="">{available.length ? "Add a guardrail…" : "Every guardrail for this placement is added"}</option>
                {available.map((g) => (
                  <option key={g.name} value={g.name}>
                    {g.label}
                    {g.usesModel ? " (uses a model)" : ""}
                  </option>
                ))}
              </Select>
            </FormField>
          </section>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ budget

export function BudgetPanel() {
  const { ed, spec, setSpec } = useSpecEditing();
  const budget = (asRecord(spec.budget) ?? {}) as BudgetSpec;
  const limits = asRecord(spec.limits) ?? {};
  const windows = Array.isArray(budget.windows) ? (budget.windows as WindowSpec[]) : [];
  const num = (key: keyof BudgetSpec, label: string, opts: { min?: number; step?: number; help?: string } = {}) => (
    <NumberField label={label} value={typeof budget[key] === "number" ? (budget[key] as number) : undefined} min={opts.min ?? 0} step={opts.step} help={opts.help} onChange={(v) => setSpec(["budget", key], v, `budget:${key}`)} />
  );
  return (
    <div className="cx-stepform" data-testid="panel-budget">
      <p className="cx-help">Per-run limits stop a run that spends too much. Windows limit spend over time for a scope, such as one tenant per day.</p>
      <h4 className="cx-subhead">Per run</h4>
      <div className="cx-grid2">
        {num("max_cost", "Max cost", { step: 0.01, help: `In ${budget.currency ?? "USD"}.` })}
        {num("max_total_tokens", "Max total tokens")}
        {num("max_input_tokens", "Max input tokens")}
        {num("max_output_tokens", "Max output tokens")}
        {num("max_model_calls", "Max model calls")}
        {num("max_tool_calls", "Max tool calls")}
        {num("max_iterations", "Max iterations")}
        {num("max_seconds", "Max seconds")}
      </div>
      <div className="cx-grid2">
        <NumberField label="Warn at" value={budget.warn_at} min={0.01} max={1} step={0.05} help="Fraction of a limit (default 0.8)." onChange={(v) => setSpec(["budget", "warn_at"], v, "budget:warn")} />
        <FormField label="When exceeded">
          <Select value={budget.on_exceed ?? "raise"} disabled={ed.readOnly} onChange={(e) => setSpec(["budget", "on_exceed"], e.target.value === "raise" ? undefined : e.target.value)}>
            <option value="raise">Fail the run</option>
            <option value="stop">Stop and return what exists</option>
            <option value="approve">Ask a person</option>
          </Select>
        </FormField>
      </div>
      <h4 className="cx-subhead">Windows</h4>
      {windows.length === 0 ? <p className="cx-help">No windows. Add one to cap spend per agent, API key, principal or claim.</p> : null}
      {windows.map((w, i) => {
        const claim = /^claim:/.test(w.scope);
        const kind = claim ? "claim" : w.scope;
        return (
          <section key={i} className="cx-case" aria-label={`Window ${i + 1}`}>
            <header className="cx-policy__head">
              <span className="cx-policy__num">Window {i + 1}</span>
              <span className="cx-grow" />
              <IconButton icon="cross" size="sm" variant="ghost" aria-label={`Remove window ${i + 1}`} onClick={() => setSpec(["budget", "windows"], windows.length === 1 ? undefined : windows.filter((_x, j) => j !== i))} />
            </header>
            <div className="cx-grid2">
              <FormField label="Scope">
                <Select
                  value={kind}
                  onChange={(e) => setSpec(["budget", "windows", i, "scope"], e.target.value === "claim" ? "claim:tenant" : e.target.value)}
                >
                  <option value="agent">agent</option>
                  <option value="key">key</option>
                  <option value="principal">principal</option>
                  <option value="claim">claim</option>
                </Select>
              </FormField>
              <FormField label="Window">
                <Select value={w.window ?? "day"} onChange={(e) => setSpec(["budget", "windows", i, "window"], e.target.value)}>
                  {BUDGET_WINDOWS.map((x) => (
                    <option key={x} value={x}>
                      {x}
                    </option>
                  ))}
                </Select>
              </FormField>
            </div>
            {claim ? (
              <FormField label="Claim name" help="A claim of the run's principal, such as tenant.">
                <Input mono value={w.scope.slice("claim:".length)} onChange={(e) => setSpec(["budget", "windows", i, "scope"], `claim:${e.target.value}`, `win:${i}:claim`)} />
              </FormField>
            ) : null}
            <div className="cx-grid2">
              <NumberField label="Max cost" value={w.max_cost} min={0} step={0.01} onChange={(v) => setSpec(["budget", "windows", i, "max_cost"], v, `win:${i}:cost`)} />
              <NumberField label="Max total tokens" value={w.max_total_tokens} min={0} onChange={(v) => setSpec(["budget", "windows", i, "max_total_tokens"], v, `win:${i}:tok`)} />
            </div>
          </section>
        );
      })}
      <div className="cx-row">
        <Button size="sm" variant="secondary" onClick={() => setSpec(["budget", "windows", windows.length], { scope: "agent", window: "day", max_cost: 10 })}>
          Add window
        </Button>
      </div>
      <h4 className="cx-subhead">Limits</h4>
      <div className="cx-grid2">
        <NumberField label="Max steps" value={typeof limits.max_steps === "number" ? limits.max_steps : undefined} min={1} max={200} placeholder="25" help="Steps per run." onChange={(v) => setSpec(["limits", "max_steps"], v, "limits:steps")} />
        <NumberField label="Timeout (s)" value={typeof limits.timeout_s === "number" ? limits.timeout_s : undefined} min={1} max={3600} placeholder="300" help="Wall-clock limit per run." onChange={(v) => setSpec(["limits", "timeout_s"], v, "limits:timeout")} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ approvals

export function ApprovalsPanel() {
  const { ed, spec, setSpec } = useSpecEditing();
  const policy = asRecord(asRecord(spec.approvals)?.policy) as PolicySpec | undefined;
  const suggestions = useMemo(() => ed.suggestContext(null, [{ root: "tool" }, { root: "args" }, { root: "payload" }]), [ed]);
  return (
    <div className="cx-stepform" data-testid="panel-approvals">
      <p className="cx-help">The agent-level policy applies to every tool call of the agent. Rules are checked in order; the first match wins. Approval steps and tools can carry their own policy.</p>
      <PolicyEditor
        policy={policy}
        suggestions={suggestions}
        sample={{ tool: "issue_refund", args: { amount: 8400 } }}
        idPrefix="agent-policy"
        set={(sub, value, coalesce) => setSpec(["approvals", "policy", ...sub], value, coalesce)}
      />
    </div>
  );
}
