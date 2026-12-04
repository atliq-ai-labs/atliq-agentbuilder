import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, CodeEditor, FormField, IconButton, Input, Tag, TagList, validateJson } from "@atliq/ui";
import { TemplateField } from "./TemplateField";
import type { SuggestContext } from "../suggest";

/** Text from a value field to a stored value: numbers, booleans, null and JSON are kept as such, the rest is text. */
export function parseLiteral(text: string): unknown {
  const t = text.trim();
  if (t.startsWith("{{")) return text;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null") return null;
  if ((t.startsWith("{") || t.startsWith("[")) && !t.startsWith("{{")) {
    try {
      return JSON.parse(t);
    } catch {
      return text;
    }
  }
  return text;
}

export function literalText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value);
}

// ------------------------------------------------------------------------------------------------ number

export function NumberField({ label, value, onChange, min, max, step, help, placeholder, error }: { label: ReactNode; value: number | undefined; onChange: (v: number | undefined) => void; min?: number; max?: number; step?: number; help?: ReactNode; placeholder?: string; error?: string }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  const last = useRef(value);
  useEffect(() => {
    if (last.current !== value) {
      last.current = value;
      setText(value === undefined ? "" : String(value));
    }
  }, [value]);
  const n = text.trim() === "" ? undefined : Number(text);
  const local = text.trim() !== "" && (Number.isNaN(n) ? "Enter a number." : min !== undefined && (n as number) < min ? `At least ${min}.` : max !== undefined && (n as number) > max ? `At most ${max}.` : undefined);
  return (
    <FormField label={label} help={help} error={error ?? local}>
      <Input
        mono
        inputMode="decimal"
        value={text}
        placeholder={placeholder}
        step={step}
        onChange={(e) => {
          const v = e.target.value;
          setText(v);
          const num = v.trim() === "" ? undefined : Number(v);
          if (v.trim() === "" || (!Number.isNaN(num) && (min === undefined || (num as number) >= min) && (max === undefined || (num as number) <= max))) {
            last.current = num;
            onChange(num);
          }
        }}
      />
    </FormField>
  );
}

// ------------------------------------------------------------------------------------------------ tags

export function TagInput({ label, value, onChange, options, placeholder, help, removeLabel }: { label: ReactNode; value: string[]; onChange: (v: string[]) => void; options?: readonly string[]; placeholder?: string; help?: ReactNode; removeLabel?: string }) {
  const [draft, setDraft] = useState("");
  const listId = useId();
  const add = (raw: string) => {
    const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const next = [...value];
    for (const p of parts) if (!next.includes(p)) next.push(p);
    onChange(next);
    setDraft("");
  };
  return (
    <FormField label={label} help={help}>
      <div className="cx-tags">
        {value.length ? (
          <TagList>
            {value.map((v) => (
              <Tag key={v} onRemove={() => onChange(value.filter((x) => x !== v))} removeLabel={removeLabel ? `${removeLabel} ${v}` : v}>
                {v}
              </Tag>
            ))}
          </TagList>
        ) : null}
        <Input
          mono
          value={draft}
          placeholder={placeholder ?? "Type and press Enter"}
          list={options ? listId : undefined}
          onChange={(e) => {
            const v = e.target.value;
            if (v.endsWith(",")) add(v);
            else setDraft(v);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add(draft);
            } else if (e.key === "Backspace" && !draft && value.length) onChange(value.slice(0, -1));
          }}
          onBlur={() => add(draft)}
        />
        {options ? (
          <datalist id={listId}>
            {options.filter((o) => !value.includes(o)).map((o) => (
              <option key={o} value={o} />
            ))}
          </datalist>
        ) : null}
      </div>
    </FormField>
  );
}

// ------------------------------------------------------------------------------------------------ key/value rows

export function KeyValueRows({
  label,
  value,
  onChange,
  suggestions,
  keyHints,
  help,
  addLabel = "Add row",
  keyLabel = "Name",
}: {
  label: ReactNode;
  value: Record<string, unknown> | undefined;
  onChange: (next: Record<string, unknown> | undefined) => void;
  suggestions: SuggestContext;
  keyHints?: string[];
  help?: ReactNode;
  addLabel?: string;
  keyLabel?: string;
}) {
  const entries = Object.entries(value ?? {});
  const listId = useId();
  const set = (index: number, key: string, text: string) => {
    const next: [string, unknown][] = entries.map(([k, v], i) => (i === index ? [key, parseLiteral(text)] : [k, v]));
    onChange(next.length ? Object.fromEntries(next) : undefined);
  };
  const rename = (index: number, key: string) => {
    const next = entries.map(([k, v], i) => [i === index ? key : k, v] as [string, unknown]);
    onChange(Object.fromEntries(next));
  };
  const missingHints = (keyHints ?? []).filter((k) => !(value && k in value));
  return (
    <fieldset className="cx-kv">
      <legend className="au-label">{label}</legend>
      {help ? <p className="cx-kv__help">{help}</p> : null}
      {entries.map(([k, v], i) => (
        <div className="cx-kv__row" key={i}>
          <FormField label={`${keyLabel} ${i + 1}`} hideLabel>
            <Input mono value={k} placeholder={keyLabel} list={keyHints ? listId : undefined} onChange={(e) => rename(i, e.target.value)} aria-label={`${keyLabel} ${i + 1}`} />
          </FormField>
          <TemplateField label={`Value of ${k || `row ${i + 1}`}`} hideLabel value={literalText(v)} suggestions={suggestions} onChange={(text) => set(i, k, text)} placeholder="Value or {{ template }}" />
          <IconButton icon="cross" size="sm" variant="ghost" aria-label={`Remove ${k || `row ${i + 1}`}`} onClick={() => {
            const next = entries.filter((_e, j) => j !== i);
            onChange(next.length ? Object.fromEntries(next) : undefined);
          }} />
        </div>
      ))}
      {keyHints ? <datalist id={listId}>{keyHints.map((k) => <option key={k} value={k} />)}</datalist> : null}
      <div className="cx-row">
        <Button size="sm" variant="secondary" onClick={() => {
          let name = "";
          if (missingHints.length) name = missingHints[0] as string;
          else for (let n = 1; ; n++) if (!(value && `field_${n}` in value)) { name = `field_${n}`; break; }
          onChange({ ...(value ?? {}), [name]: "" });
        }}>
          {addLabel}
        </Button>
      </div>
    </fieldset>
  );
}

// ------------------------------------------------------------------------------------------------ JSON

export function JsonField({ label, value, onChange, help, height = 140, ariaLabel, allowEmpty = true }: { label: ReactNode; value: unknown; onChange: (v: unknown | undefined) => void; help?: ReactNode; height?: number; ariaLabel?: string; allowEmpty?: boolean }) {
  const pretty = useMemo(() => (value === undefined ? "" : JSON.stringify(value, null, 2)), [value]);
  const [text, setText] = useState(pretty);
  const lastEmitted = useRef<string>(pretty);
  useEffect(() => {
    if (JSON.stringify(value) !== lastEmitted.current && pretty !== text) {
      setText(pretty);
      lastEmitted.current = JSON.stringify(value) ?? "";
    }
    // only when the value changes from outside (undo, YAML edit)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pretty]);
  const diagnostics = useMemo(() => (text.trim() ? validateJson(text) : []), [text]);
  const error = diagnostics[0]?.message;
  return (
    <FormField label={label} help={help} error={error ? `JSON: ${error}` : undefined}>
      {(props) => (
        <div className="cx-json" id={props.id}>
          <CodeEditor
            value={text}
            language="json"
            height={height}
            lineNumbers={false}
            ariaLabel={ariaLabel ?? (typeof label === "string" ? label : "JSON")}
            diagnostics={diagnostics}
            onChange={(v) => {
              setText(v);
              if (!v.trim()) {
                if (allowEmpty) {
                  lastEmitted.current = "";
                  onChange(undefined);
                }
                return;
              }
              try {
                const parsed = JSON.parse(v);
                lastEmitted.current = JSON.stringify(parsed) ?? "";
                onChange(parsed);
              } catch {
                /* keep typing: the error is shown under the field */
              }
            }}
          />
        </div>
      )}
    </FormField>
  );
}
