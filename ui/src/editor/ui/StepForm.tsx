import { useEffect, useMemo, useState } from "react";
import { Badge, Button, FormField, IconButton, Input, Segmented, Select, Switch } from "@atliq/ui";
import { RETRY_KINDS } from "../../spec/catalog";
import { asRecord, stepsOf, STEP_LABELS, type ApprovalStep, type BranchStep, type EndStep, type LlmStep, type AgentStep, type Step, type ToolStep } from "../../spec/types";
import { HANDLE_DEFAULT, HANDLE_NEXT, HANDLE_REJECT, caseHandle } from "../../spec/graph";
import { addCase, connect, disconnect, duplicateStep, moveCase, removeCase, removeStep, renameStep, setStart, setStepField } from "../yamlOps";
import { useEditor } from "../context";
import { JsonField, KeyValueRows, NumberField, TagInput } from "./forms";
import { PolicyEditor } from "./PolicyEditor";
import { TemplateField } from "./TemplateField";

type Path = (string | number)[];

const ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function useStepEditing(step: Step) {
  const ed = useEditor();
  const id = String(step.id);
  const set = (path: Path, value: unknown, coalesce?: string) => ed.edit((t) => setStepField(t, id, path, value), coalesce ? { coalesce: `${id}:${coalesce}` } : undefined);
  const suggestions = ed.suggestContext(id);
  return { ed, id, set, suggestions };
}

function IdField({ step }: { step: Step }) {
  const { ed, id } = useStepEditing(step);
  const [draft, setDraft] = useState(id);
  useEffect(() => setDraft(id), [id]);
  const taken = stepsOf(ed.json).some((s) => s.id === draft && s.id !== id);
  const error = !draft ? "An id is required." : !ID_PATTERN.test(draft) ? "Start with a letter or underscore; use letters, digits and underscores, so templates can read steps.<id>." : taken ? `Another step already uses ${draft}.` : undefined;
  const commit = () => {
    if (error || draft === id) {
      if (error) setDraft(id);
      return;
    }
    ed.edit((t) => renameStep(t, id, draft));
    ed.select(draft);
  };
  return (
    <FormField label="Step id" error={error} help="Referenced as steps.<id>.output in templates. Renaming updates every reference.">
      <Input
        mono
        value={draft}
        disabled={ed.readOnly}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
    </FormField>
  );
}

function TargetSelect({ label, step, handle, help }: { label: string; step: Step; handle: string; help?: string }) {
  const { ed, id } = useStepEditing(step);
  const ids = stepsOf(ed.json).map((s) => String(s.id)).filter((x) => x !== id);
  let current = "";
  if (handle === HANDLE_NEXT) current = typeof step.next === "string" ? step.next : "";
  else if (handle === HANDLE_REJECT) current = typeof (step as ApprovalStep).on_reject === "string" ? ((step as ApprovalStep).on_reject as string) : "";
  else if (handle === HANDLE_DEFAULT) current = typeof (step as BranchStep).default === "string" ? ((step as BranchStep).default as string) : "";
  else {
    const i = Number(handle.replace("case-", ""));
    current = String(asRecord(((step as BranchStep).cases ?? [])[i])?.next ?? "");
  }
  const none = handle === HANDLE_NEXT ? "Next step in the list" : handle === HANDLE_REJECT ? "Fail the run" : "Not connected";
  return (
    <FormField label={label} help={help}>
      <Select
        value={current}
        disabled={ed.readOnly}
        onChange={(e) => {
          const v = e.target.value;
          ed.edit((t) => (v ? connect(t, id, handle, v) : disconnect(t, id, handle)));
        }}
      >
        <option value="">{none}</option>
        {current && !ids.includes(current) ? <option value={current}>{current} (missing)</option> : null}
        {ids.map((x) => (
          <option key={x} value={x}>
            {x}
          </option>
        ))}
      </Select>
    </FormField>
  );
}

function OutputFields({ step, outputPath = ["output"] }: { step: LlmStep | AgentStep; outputPath?: Path }) {
  const { set } = useStepEditing(step);
  const out = asRecord(step.output);
  const json = out?.format === "json";
  return (
    <>
      <FormField label="Output format">
        <Segmented
          aria-label="Output format"
          size="sm"
          value={json ? "json" : "text"}
          onValueChange={(v) => set(outputPath, v === "json" ? { format: "json", schema: out?.schema ?? { type: "object", properties: {} } } : undefined)}
          options={[
            { value: "text", label: "Text" },
            { value: "json", label: "JSON" },
          ]}
        />
      </FormField>
      {json ? <JsonField label="Output schema" value={out?.schema} onChange={(v) => set([...outputPath, "schema"], v)} help="A JSON Schema. Later steps read steps.<id>.output.<property>." ariaLabel={`Output schema of ${String(step.id)}`} /> : null}
    </>
  );
}

function ModelSelect({ step }: { step: LlmStep | AgentStep }) {
  const { ed, set } = useStepEditing(step);
  return (
    <FormField label="Model" help="Leave on the agent default unless this step needs another alias.">
      <Select value={step.model ?? ""} disabled={ed.readOnly} onChange={(e) => set(["model"], e.target.value || undefined)}>
        <option value="">Agent default</option>
        {step.model && !ed.models.some((m) => m.alias === step.model) ? <option value={step.model}>{step.model} (unknown alias)</option> : null}
        {ed.models.map((m) => (
          <option key={m.alias} value={m.alias}>
            {m.alias}
          </option>
        ))}
      </Select>
    </FormField>
  );
}

function LlmForm({ step }: { step: LlmStep }) {
  const { set, suggestions } = useStepEditing(step);
  return (
    <>
      <TemplateField label="Prompt" required multiline rows={6} value={step.prompt ?? ""} suggestions={suggestions} onChange={(v) => set(["prompt"], v, "prompt")} help="What the model is asked. Use {{ input.field }} and {{ steps.id.output }}." />
      <TemplateField label="System" multiline rows={3} value={step.system ?? ""} suggestions={suggestions} onChange={(v) => set(["system"], v || undefined, "system")} help="Overrides the agent instructions for this step." />
      <ModelSelect step={step} />
      <div className="cx-grid2">
        <NumberField label="Temperature" value={step.temperature} min={0} max={2} step={0.1} onChange={(v) => set(["temperature"], v)} />
        <NumberField label="Max tokens" value={step.max_tokens} min={1} onChange={(v) => set(["max_tokens"], v)} />
      </div>
      <Switch label="Include conversation history" checked={!!step.history} onChange={(e) => set(["history"], e.target.checked ? true : undefined)} />
      <OutputFields step={step} />
      <TargetSelect label="Next step" step={step} handle={HANDLE_NEXT} />
    </>
  );
}

function AgentForm({ step }: { step: AgentStep }) {
  const { ed, set, suggestions } = useStepEditing(step);
  const specTools = useMemo(() => {
    const list = asRecord(asRecord(ed.json)?.spec)?.tools;
    return Array.isArray(list) ? list.filter((t): t is string => typeof t === "string") : [];
  }, [ed.json]);
  return (
    <>
      <TemplateField label="Prompt" required multiline rows={6} value={step.prompt ?? ""} suggestions={suggestions} onChange={(v) => set(["prompt"], v, "prompt")} help="The task for the model loop." />
      <TemplateField label="System" multiline rows={3} value={step.system ?? ""} suggestions={suggestions} onChange={(v) => set(["system"], v || undefined, "system")} />
      <TagInput label="Tools this step may call" value={step.tools ?? []} options={specTools} onChange={(v) => set(["tools"], v.length ? v : undefined)} placeholder="Choose from the agent's tools" help="Empty means every tool listed on the agent." />
      <NumberField label="Max iterations" value={step.max_iterations} min={1} max={50} onChange={(v) => set(["max_iterations"], v)} help="Model calls before the step gives up (default 8)." />
      <ModelSelect step={step} />
      <Switch label="Include conversation history" checked={!!step.history} onChange={(e) => set(["history"], e.target.checked ? true : undefined)} />
      <OutputFields step={step} />
      <TargetSelect label="Next step" step={step} handle={HANDLE_NEXT} />
    </>
  );
}

function ToolForm({ step }: { step: ToolStep }) {
  const { ed, id, set, suggestions } = useStepEditing(step);
  const tool = ed.tools.find((t) => t.name === step.tool);
  const schemaProps = Object.keys(asRecord(asRecord(tool?.input_schema)?.properties) ?? {});
  const required = Array.isArray(asRecord(tool?.input_schema)?.required) ? ((tool?.input_schema as { required: string[] }).required) : [];
  const args = asRecord(step.args) ?? {};
  const missing = required.filter((k) => !(k in args));
  const retry = asRecord(step.retry);
  const approvalSuggest = ed.suggestContext(id, [
    { root: "tool" },
    { root: "args", keys: schemaProps },
  ]);
  return (
    <>
      <FormField label="Tool" required error={step.tool && !tool ? `${step.tool} is not registered. Choose another tool or register it on the Tools page.` : undefined}>
        <Select value={step.tool ?? ""} disabled={ed.readOnly} onChange={(e) => set(["tool"], e.target.value)}>
          <option value="">Choose a tool</option>
          {step.tool && !tool ? <option value={step.tool}>{step.tool} (not registered)</option> : null}
          {ed.tools.map((t) => (
            <option key={t.id} value={t.name}>
              {t.name} ({t.type})
            </option>
          ))}
        </Select>
      </FormField>
      {tool ? (
        <p className="cx-help">
          <Badge>{tool.type}</Badge> {tool.description ?? "No description."}
        </p>
      ) : null}
      <KeyValueRows label="Arguments" value={step.args} suggestions={suggestions} keyHints={schemaProps} onChange={(v) => set(["args"], v ?? {})} addLabel="Add argument" keyLabel="Argument" help="Values may use templates. Numbers, true, false, null and JSON are stored as such." />
      {missing.length ? (
        <div className="cx-row">
          <Button size="sm" variant="secondary" onClick={() => set(["args"], { ...args, ...Object.fromEntries(missing.map((k) => [k, ""])) })}>
            Add required: {missing.join(", ")}
          </Button>
        </div>
      ) : null}
      <div className="cx-grid2">
        <NumberField label="Timeout (s)" value={step.timeout_s} min={0.1} onChange={(v) => set(["timeout_s"], v)} help="Default 30." />
        <FormField label="On error">
          <Select value={step.on_error ?? "fail"} disabled={ed.readOnly} onChange={(e) => set(["on_error"], e.target.value === "fail" ? undefined : e.target.value)}>
            <option value="fail">Fail the run</option>
            <option value="continue">Continue with an error result</option>
          </Select>
        </FormField>
      </div>
      <Switch label="Retry this call" checked={!!retry} onChange={(e) => set(["retry"], e.target.checked ? { max_attempts: 3, backoff_s: 0.5 } : undefined)} />
      {retry ? (
        <div className="cx-nested">
          <div className="cx-grid2">
            <NumberField label="Max attempts" value={Number(retry.max_attempts ?? 3)} min={1} max={20} onChange={(v) => set(["retry", "max_attempts"], v ?? 3, "retry")} />
            <NumberField label="Backoff (s)" value={Number(retry.backoff_s ?? 0.5)} min={0} step={0.1} onChange={(v) => set(["retry", "backoff_s"], v ?? 0.5, "retry")} />
          </div>
          <TagInput label="Retry on" value={Array.isArray(retry.retry_on) ? (retry.retry_on as string[]) : [...RETRY_KINDS]} options={RETRY_KINDS} onChange={(v) => set(["retry", "retry_on"], v)} help="A 400 response is never retried." />
        </div>
      ) : null}
      <details className="cx-disclosure" open={!!step.approval}>
        <summary>Approval policy for this call</summary>
        <p className="cx-help">Rules that decide whether this tool call needs a person. Variables: tool, args, input, steps, principal.</p>
        <PolicyEditor
          policy={step.approval}
          suggestions={approvalSuggest}
          sample={{ tool: step.tool ?? "", args: Object.fromEntries((schemaProps.length ? schemaProps : Object.keys(args)).map((k) => [k, typeof args[k] === "number" ? args[k] : k === "amount" ? 1000 : ""])) }}
          idPrefix={`${id}:approval`}
          set={(sub, value, coalesce) => set(["approval", ...sub], value, coalesce)}
        />
      </details>
      <TargetSelect label="Next step" step={step} handle={HANDLE_NEXT} />
    </>
  );
}

function BranchForm({ step }: { step: BranchStep }) {
  const { ed, id, suggestions } = useStepEditing(step);
  const cases = Array.isArray(step.cases) ? step.cases : [];
  return (
    <>
      <p className="cx-help">Cases are checked in order; the first condition that is true decides where the run goes. Each case and the default have an output handle on the canvas.</p>
      {cases.map((c, i) => (
        <section key={i} className="cx-case" aria-label={`Case ${i + 1}`}>
          <header className="cx-policy__head">
            <span className="cx-policy__num">Case {i + 1}</span>
            <span className="cx-grow" />
            <IconButton icon="arrow-up" size="sm" variant="ghost" aria-label={`Move case ${i + 1} up`} disabled={i === 0} onClick={() => ed.edit((t) => moveCase(t, id, i, -1))} />
            <IconButton icon="arrow-down" size="sm" variant="ghost" aria-label={`Move case ${i + 1} down`} disabled={i === cases.length - 1} onClick={() => ed.edit((t) => moveCase(t, id, i, 1))} />
            <IconButton icon="cross" size="sm" variant="ghost" aria-label={`Remove case ${i + 1}`} onClick={() => ed.edit((t) => removeCase(t, id, i))} />
          </header>
          <TemplateField label="When" value={c.when ?? ""} suggestions={suggestions} onChange={(v) => ed.edit((t) => setStepField(t, id, ["cases", i, "when"], v), { coalesce: `${id}:case:${i}` })} placeholder="{{ steps.classify.output.urgent }}" />
          <TargetSelect label="Go to" step={step} handle={caseHandle(i)} />
        </section>
      ))}
      <div className="cx-row">
        <Button size="sm" variant="secondary" onClick={() => ed.edit((t) => addCase(t, id))}>
          Add case
        </Button>
      </div>
      <TargetSelect label="Default" step={step} handle={HANDLE_DEFAULT} help="Where the run goes when no case matches. Required." />
    </>
  );
}

function ApprovalForm({ step }: { step: ApprovalStep }) {
  const { ed, id, set, suggestions } = useStepEditing(step);
  const payload = asRecord(step.payload) ?? {};
  const payloadKeys = Object.keys(payload);
  const policySuggest = ed.suggestContext(id, [
    { root: "payload", keys: payloadKeys },
    { root: "args", keys: ["payload"] },
    { root: "tool" },
  ]);
  return (
    <>
      <TemplateField label="Title" required value={step.title ?? ""} suggestions={suggestions} onChange={(v) => set(["title"], v, "title")} help="Shown in the approvals inbox." />
      <TemplateField label="Summary" multiline rows={3} value={step.summary ?? ""} suggestions={suggestions} onChange={(v) => set(["summary"], v || undefined, "summary")} help="One or two lines for the approver." />
      <KeyValueRows label="Payload" value={step.payload} suggestions={suggestions} addLabel="Add field" keyLabel="Field" onChange={(v) => set(["payload"], v)} help="The values a person decides on. Policy rules read payload.<field>." />
      <TagInput label="Editable fields" value={step.editable ?? []} options={payloadKeys} onChange={(v) => set(["editable"], v.length ? v : undefined)} help="Approvers may change only these payload fields." />
      <NumberField label="Timeout (s)" value={step.timeout_s} min={1} onChange={(v) => set(["timeout_s"], v)} help="How long the request waits when the policy sets no expiry (default 86400)." />
      <h4 className="cx-subhead">Policy</h4>
      <p className="cx-help">Without rules the step always waits for one approver of any role. Add rules to decide by payload, or to allow small amounts without a person.</p>
      <PolicyEditor
        policy={step.policy}
        suggestions={policySuggest}
        sample={{ payload: Object.fromEntries(payloadKeys.map((k) => [k, typeof payload[k] === "number" ? payload[k] : k === "amount" ? 8400 : ""])) }}
        idPrefix={`${id}:policy`}
        set={(sub, value, coalesce) => set(["policy", ...sub], value, coalesce)}
      />
      <TargetSelect label="When approved" step={step} handle={HANDLE_NEXT} />
      <TargetSelect label="When rejected (on_reject)" step={step} handle={HANDLE_REJECT} help="Without a target a rejection fails the run." />
    </>
  );
}

function EndForm({ step }: { step: EndStep }) {
  const { set, suggestions } = useStepEditing(step);
  const out = step.output;
  const isText = typeof out === "string";
  return (
    <>
      {isText ? (
        <>
          <TemplateField label="Output" multiline rows={4} value={out as string} suggestions={suggestions} onChange={(v) => set(["output"], v, "output")} />
          <div className="cx-row">
            <Button size="sm" variant="secondary" onClick={() => set(["output"], { text: out as string })}>
              Use fields
            </Button>
          </div>
        </>
      ) : (
        <>
          <KeyValueRows label="Output" value={asRecord(out) ?? undefined} suggestions={suggestions} addLabel="Add field" keyLabel="Field" onChange={(v) => set(["output"], v ?? {})} help="What the run returns. Values may use templates." />
          <div className="cx-row">
            <Button size="sm" variant="secondary" onClick={() => set(["output"], "")}>
              Use plain text
            </Button>
          </div>
        </>
      )}
    </>
  );
}

export function StepForm({ step }: { step: Step }) {
  const { ed, id } = useStepEditing(step);
  const isStart = asRecord(asRecord(asRecord(ed.json)?.spec)?.workflow)?.start === id;
  return (
    <div className="cx-stepform" data-testid={`form-${step.type}`}>
      <div className="cx-stepform__head">
        <Badge variant="solid">{STEP_LABELS[step.type]}</Badge>
        <span className="cx-mono cx-truncate">{id}</span>
      </div>
      <IdField step={step} />
      <Switch label="Start step" checked={isStart} disabled={isStart || ed.readOnly} onChange={() => ed.edit((t) => setStart(t, id))} />
      {step.type === "llm" ? <LlmForm step={step} /> : null}
      {step.type === "agent" ? <AgentForm step={step} /> : null}
      {step.type === "tool" ? <ToolForm step={step} /> : null}
      {step.type === "branch" ? <BranchForm step={step} /> : null}
      {step.type === "approval" ? <ApprovalForm step={step} /> : null}
      {step.type === "end" ? <EndForm step={step} /> : null}
      <div className="cx-stepform__actions">
        <Button
          size="sm"
          variant="secondary"
          disabled={ed.readOnly}
          onClick={() => {
            let newId = "";
            ed.edit((t) => {
              const r = duplicateStep(t, id);
              newId = r.id;
              return r.text;
            });
            if (newId) ed.select(newId);
          }}
        >
          Duplicate
        </Button>
        <Button
          size="sm"
          variant="danger"
          confirm
          confirmLabel={`Delete ${id}?`}
          disabled={ed.readOnly}
          onClick={() => {
            ed.edit((t) => removeStep(t, id));
            ed.select(null);
          }}
        >
          Delete step
        </Button>
      </div>
    </div>
  );
}
