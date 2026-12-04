import { useState } from "react";
import { Banner, Button, CodeEditor, FormField, IconButton, Input, Segmented, Select, Switch, validateJson } from "@atliq/ui";
import { describeRequirement, evaluatePolicy, type PolicyResult } from "../../spec/policy";
import type { PolicyRule, PolicySpec, RequireSpec } from "../../spec/types";
import type { SuggestContext } from "../suggest";
import { NumberField, TagInput } from "./forms";
import { TemplateField } from "./TemplateField";

type Path = (string | number)[];
type Outcome = "require" | "allow" | "deny";

const UNITS = [
  { value: "60", label: "minutes" },
  { value: "3600", label: "hours" },
  { value: "86400", label: "days" },
];

function outcomeOf(rule: PolicyRule): Outcome {
  if (rule.require) return "require";
  if (rule.deny !== undefined) return "deny";
  return "allow";
}

function unitFor(seconds: number | undefined): string {
  if (!seconds) return "3600";
  if (seconds % 86400 === 0) return "86400";
  if (seconds % 3600 === 0) return "3600";
  return "60";
}

function RequireFields({ req, set, base, idPrefix }: { req: RequireSpec; set: (subpath: Path, value: unknown, coalesce?: string) => void; base: Path; idPrefix: string }) {
  const [unit, setUnit] = useState(unitFor(req.expires_in_s));
  const amount = req.expires_in_s ? req.expires_in_s / Number(unit) : undefined;
  return (
    <div className="cx-policy__require">
      <TagInput label="Required roles" value={req.roles ?? []} onChange={(v) => set([...base, "roles"], v.length ? v : undefined)} placeholder="finance_lead" help="One of these roles is needed to decide. Leave empty to allow any approver." />
      <div className="cx-grid2">
        <NumberField label="Approvals needed" value={req.count ?? 1} min={1} max={20} onChange={(v) => set([...base, "count"], v === 1 ? undefined : v, `${idPrefix}:count`)} help="Distinct approvers." />
        <div className="cx-expiry">
          <NumberField label="Expires after" value={amount} min={0} onChange={(v) => set([...base, "expires_in_s"], v ? Math.round(v * Number(unit)) : undefined, `${idPrefix}:exp`)} help="Empty means the step timeout." />
          <FormField label="Unit" hideLabel>
            <Select
              aria-label="Expiry unit"
              value={unit}
              onChange={(e) => {
                setUnit(e.target.value);
                if (req.expires_in_s) set([...base, "expires_in_s"], Math.round((amount ?? 0) * Number(e.target.value)));
              }}
            >
              {UNITS.map((u) => (
                <option key={u.value} value={u.value}>
                  {u.label}
                </option>
              ))}
            </Select>
          </FormField>
        </div>
      </div>
      <Switch label="Separation of duties" checked={!!req.separation_of_duties} onChange={(e) => set([...base, "separation_of_duties"], e.target.checked ? true : undefined)} />
      <p className="cx-help">The run's own principal cannot approve when this is on.</p>
      <TagInput label="Editable fields" value={req.editable ?? []} onChange={(v) => set([...base, "editable"], v.length ? v : undefined)} placeholder="amount" help="Approvers may change only these fields (Edit and approve)." />
    </div>
  );
}

export interface PolicyEditorProps {
  policy: PolicySpec | undefined;
  /** Writes a value (or removes it, when undefined) at a path relative to the policy. */
  set: (subpath: Path, value: unknown, coalesce?: string) => void;
  suggestions: SuggestContext;
  /** The starting sample for the rule tester. */
  sample: Record<string, unknown>;
  idPrefix: string;
}

/** An approval policy as an editable rule list (when, outcome, roles, count, separation of duties, expiry) with a rule tester. */
export function PolicyEditor({ policy, set, suggestions, sample, idPrefix }: PolicyEditorProps) {
  const rules = policy?.rules ?? [];
  const def = policy?.default;
  const defaultKind: Outcome = def && typeof def === "object" ? ("deny" in def ? "deny" : "require") : "allow";

  const replaceRule = (index: number, rule: PolicyRule) => set(["rules", index], rule);
  const setOutcome = (index: number, rule: PolicyRule, outcome: Outcome) => {
    const { when } = rule;
    if (outcome === "require") replaceRule(index, { when, require: { roles: [], count: 1 } });
    else if (outcome === "deny") replaceRule(index, { when, deny: "denied by policy" });
    else replaceRule(index, { when, allow: true });
  };

  return (
    <div className="cx-policy">
      {rules.length === 0 ? <p className="cx-help">No rules: every call is {defaultKind === "allow" ? "allowed without a human" : defaultKind === "deny" ? "denied" : "sent for approval"}. Rules are checked in order and the first match wins.</p> : null}
      {rules.map((rule, i) => {
        const outcome = outcomeOf(rule);
        const base: Path = ["rules", i, "require"];
        return (
          <section key={i} className="cx-policy__rule" aria-label={`Rule ${i + 1}`}>
            <header className="cx-policy__head">
              <span className="cx-policy__num">Rule {i + 1}</span>
              <span className="cx-grow" />
              <IconButton icon="arrow-up" size="sm" variant="ghost" aria-label={`Move rule ${i + 1} up`} disabled={i === 0} onClick={() => set(["rules"], swap(rules, i, i - 1))} />
              <IconButton icon="arrow-down" size="sm" variant="ghost" aria-label={`Move rule ${i + 1} down`} disabled={i === rules.length - 1} onClick={() => set(["rules"], swap(rules, i, i + 1))} />
              <IconButton icon="cross" size="sm" variant="ghost" aria-label={`Remove rule ${i + 1}`} onClick={() => set(["rules"], rules.length === 1 ? undefined : rules.filter((_r, j) => j !== i))} />
            </header>
            <TemplateField label="When" value={rule.when ?? ""} suggestions={suggestions} onChange={(v) => set(["rules", i, "when"], v, `${idPrefix}:when:${i}`)} placeholder="{{ payload.amount > 5000 }}" help="A condition. The rule applies when it is true." />
            <FormField label="Then">
              <Segmented
                aria-label={`Outcome of rule ${i + 1}`}
                size="sm"
                value={outcome}
                onValueChange={(v) => setOutcome(i, rule, v as Outcome)}
                options={[
                  { value: "require", label: "Require approval" },
                  { value: "allow", label: "Allow" },
                  { value: "deny", label: "Deny" },
                ]}
              />
            </FormField>
            {outcome === "require" ? <RequireFields req={rule.require ?? {}} set={set} base={base} idPrefix={`${idPrefix}:r${i}`} /> : null}
            {outcome === "deny" ? (
              <FormField label="Reason">
                <Input value={rule.deny ?? ""} onChange={(e) => set(["rules", i, "deny"], e.target.value, `${idPrefix}:deny:${i}`)} />
              </FormField>
            ) : null}
          </section>
        );
      })}
      <div className="cx-row">
        <Button size="sm" variant="secondary" onClick={() => set(["rules", rules.length], { when: "{{ true }}", require: { roles: [], count: 1 } })}>
          Add rule
        </Button>
      </div>
      <section className="cx-policy__default" aria-label="Default outcome">
        <FormField label="When no rule matches">
          <Segmented
            aria-label="Default outcome"
            size="sm"
            value={defaultKind}
            onValueChange={(v) => {
              if (v === "allow") set(["default"], rules.length ? "allow" : undefined);
              else if (v === "deny") set(["default"], { deny: "denied by policy" });
              else set(["default"], { require: { roles: [], count: 1 } });
            }}
            options={[
              { value: "allow", label: "Allow" },
              { value: "require", label: "Require approval" },
              { value: "deny", label: "Deny" },
            ]}
          />
        </FormField>
        {defaultKind === "require" && def && typeof def === "object" && "require" in def ? <RequireFields req={def.require} set={set} base={["default", "require"]} idPrefix={`${idPrefix}:def`} /> : null}
        {defaultKind === "deny" && def && typeof def === "object" && "deny" in def ? (
          <FormField label="Reason">
            <Input value={def.deny} onChange={(e) => set(["default", "deny"], e.target.value, `${idPrefix}:defdeny`)} />
          </FormField>
        ) : null}
      </section>
      <RuleTester policy={policy} sample={sample} idPrefix={idPrefix} />
    </div>
  );
}

function swap<T>(list: T[], a: number, b: number): T[] {
  const copy = [...list];
  [copy[a], copy[b]] = [copy[b] as T, copy[a] as T];
  return copy;
}

function RuleTester({ policy, sample, idPrefix }: { policy: PolicySpec | undefined; sample: Record<string, unknown>; idPrefix: string }) {
  // the sample follows the payload fields of the step until the person edits it
  const [edited, setText] = useState<string | null>(null);
  const text = edited ?? JSON.stringify(sample, null, 2);
  const [result, setResult] = useState<PolicyResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = () => {
    const diags = validateJson(text);
    if (diags.length) {
      setError(`The sample is not valid JSON: ${diags[0]?.message}`);
      setResult(null);
      return;
    }
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError("The sample must be a JSON object, for example {\"payload\": {\"amount\": 8400}}.");
      setResult(null);
      return;
    }
    setError(null);
    const vars: Record<string, unknown> = { input: {}, steps: {}, principal: { id: "ops-bot", roles: ["ops"], claims: {} }, metadata: {}, ...(parsed as Record<string, unknown>) };
    if (vars.args === undefined && vars.payload !== undefined) vars.args = { payload: vars.payload };
    setResult(evaluatePolicy(policy, vars));
  };

  return (
    <section className="cx-tester" aria-label="Test rule">
      <h4 className="cx-subhead">Test rule</h4>
      <p className="cx-help">Evaluate the rules against a sample. Variables: payload, tool, args, input, steps, principal.</p>
      <FormField label="Sample">
        {(props) => (
          <div id={props.id}>
            <CodeEditor value={text} language="json" height={110} lineNumbers={false} ariaLabel={`Sample for ${idPrefix}`} onChange={setText} />
          </div>
        )}
      </FormField>
      <div className="cx-row">
        <Button size="sm" variant="secondary" onClick={run}>
          Test rule
        </Button>
      </div>
      <div aria-live="polite" className="cx-tester__out">
        {error ? <Banner variant="alert">{error}</Banner> : null}
        {result ? (
          <div className="cx-tester__result" data-testid="rule-result">
            <p className="cx-tester__verdict">
              {result.kind === "require" ? <strong>Needs approval.</strong> : result.kind === "deny" ? <strong>Denied.</strong> : <strong>Allowed.</strong>}{" "}
              {result.ruleIndex === null ? "No rule matched, so the default applies" : `Rule ${result.ruleIndex + 1} matched`}
              {result.kind === "require" ? `: ${describeRequirement(result.require)}.` : result.kind === "deny" ? `: ${result.reason ?? "denied by policy"}.` : "."}
            </p>
            <ul className="cx-tester__rules">
              {result.matches.map((m, i) => (
                <li key={i}>
                  <span className="cx-mono">Rule {i + 1}</span> {m === true ? "✓ condition true" : m === false ? "– condition false" : `! ${m}`}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}
