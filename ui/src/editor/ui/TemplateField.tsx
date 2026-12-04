import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { FormField, Input, Textarea } from "@atliq/ui";
import { checkTemplate } from "../../lib/template";
import { suggest, tokenAt, type SuggestContext, type TokenAt } from "../suggest";

export interface TemplateFieldProps {
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  suggestions: SuggestContext;
  multiline?: boolean;
  rows?: number;
  help?: ReactNode;
  required?: boolean;
  placeholder?: string;
  hideLabel?: boolean;
  /** Not a template field (no `{{ }}` checks), only monospace. */
  plain?: boolean;
  error?: string;
  disabled?: boolean;
  /** Accessible name when the label is hidden. */
  "data-testid"?: string;
}

/**
 * A text field for values that may contain templates. It is monospace, offers completions for `input.` and
 * `steps.<id>.output.` while the caret is inside `{{ }}` (or on Ctrl+Space), and reports a syntax error under the
 * field as soon as a template stops parsing.
 */
export function TemplateField({ label, value, onChange, suggestions, multiline, rows = 4, help, required, placeholder, hideLabel, plain, error, disabled, ...rest }: TemplateFieldProps) {
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const listId = useId();
  const [token, setToken] = useState<TokenAt | null>(null);
  const [forced, setForced] = useState(false);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);

  const items = useMemo(() => {
    if (!token) return [];
    return suggest(token.prefix, suggestions, 8);
  }, [token, suggestions]);
  const open = items.length > 0 && dismissed !== `${token?.start}:${token?.prefix}`;

  const refresh = useCallback(
    (el: HTMLInputElement | HTMLTextAreaElement) => {
      const caret = el.selectionStart ?? el.value.length;
      let t = tokenAt(el.value, caret);
      if (!t && forced) {
        const m = /[A-Za-z_][A-Za-z0-9_.]*$/.exec(el.value.slice(0, caret));
        t = { start: m ? m.index : caret, end: caret, prefix: m ? m[0] : "" };
      }
      setToken(t);
      setActive(0);
    },
    [forced],
  );

  useEffect(() => {
    setActive((a) => Math.min(a, Math.max(0, items.length - 1)));
  }, [items.length]);

  const accept = (path: string) => {
    const el = ref.current;
    if (!el || !token) return;
    const next = `${value.slice(0, token.start)}${path}${value.slice(token.end)}`;
    onChange(next);
    setToken(null);
    setForced(false);
    const caret = token.start + path.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === " ") {
      e.preventDefault();
      setForced(true);
      const el = e.currentTarget;
      const caret = el.selectionStart ?? el.value.length;
      const m = /[A-Za-z_][A-Za-z0-9_.]*$/.exec(el.value.slice(0, caret));
      setToken({ start: m ? m.index : caret, end: caret, prefix: m ? m[0] : "" });
      setDismissed(null);
      return;
    }
    if (!open) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (a + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a - 1 + items.length) % items.length);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      accept(items[active] as string);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setDismissed(`${token?.start}:${token?.prefix}`);
    }
  };

  const templateError = plain ? null : checkTemplate(value);
  const shownError = error ?? (templateError ? `Template: ${templateError}` : undefined);
  const common = {
    ref,
    value,
    disabled,
    placeholder,
    // a text area cannot be a combobox: it stays a textbox that announces its suggestion list
    ...(multiline ? {} : { role: "combobox" as const, "aria-expanded": open }),
    "aria-controls": open ? listId : undefined,
    "aria-autocomplete": "list" as const,
    "aria-activedescendant": open ? `${listId}-${active}` : undefined,
    spellCheck: false,
    autoComplete: "off",
    onChange: (e: { target: HTMLInputElement | HTMLTextAreaElement }) => {
      onChange(e.target.value);
      setDismissed(null);
      refresh(e.target);
    },
    onKeyDown,
    onKeyUp: (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) refresh(e.currentTarget);
    },
    onClick: (e: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) => refresh(e.currentTarget),
    onBlur: () => {
      setToken(null);
      setForced(false);
    },
  };
  return (
    <FormField label={label} help={help} error={shownError} required={required} hideLabel={hideLabel}>
      <div className="cx-tpl">
        {multiline ? <Textarea code rows={rows} {...(common as object)} data-testid={rest["data-testid"]} /> : <Input mono {...(common as object)} data-testid={rest["data-testid"]} />}
        {open ? (
          <ul id={listId} role="listbox" className="cx-tpl__list" aria-label="Suggestions">
            {items.map((item, i) => (
              <li
                key={item}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={i === active ? "cx-tpl__item is-active" : "cx-tpl__item"}
                onMouseDown={(e) => {
                  e.preventDefault();
                  accept(item);
                }}
                onMouseEnter={() => setActive(i)}
              >
                <span className="cx-tpl__match">{item.slice(0, token?.prefix.length ?? 0)}</span>
                {item.slice(token?.prefix.length ?? 0)}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </FormField>
  );
}
