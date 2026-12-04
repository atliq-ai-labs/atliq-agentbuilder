import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Kbd, KbdSeq, useHotkeys, useOverlay, type CommandItem } from "@atliq/ui";
import { rankCommands } from "./rank";

export interface CommandMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: CommandItem[];
  placeholder: string;
  label: string;
  emptyLabel: string;
}

/** The command palette (Ctrl or Cmd K): the design system's look, with prefix-first ranking of pages, agents and runs. */
export function CommandMenu({ open, onOpenChange, items, placeholder, label, emptyLabel }: CommandMenuProps) {
  const uid = useId();
  const listId = `${uid}-list`;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useHotkeys({ "mod+k": () => onOpenChange(!open) });
  useOverlay({ open, onClose: () => onOpenChange(false), containerRef: panelRef });

  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
    }
  }, [open]);

  const results = useMemo(() => rankCommands(items, query), [items, query]);
  const current = Math.min(active, Math.max(results.length - 1, 0));
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current, results]);

  function run(item: CommandItem | undefined) {
    if (!item || item.disabled) return;
    onOpenChange(false);
    item.onSelect();
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const n = results.length;
    if (event.key === "ArrowDown") setActive(n ? (current + 1) % n : 0);
    else if (event.key === "ArrowUp") setActive(n ? (current - 1 + n) % n : 0);
    else if (event.key === "Home") setActive(0);
    else if (event.key === "End") setActive(Math.max(n - 1, 0));
    else if (event.key === "Enter") run(results[current]);
    else return;
    event.preventDefault();
  }

  if (!open) return null;
  let lastGroup: string | undefined | null = null;
  return createPortal(
    <div
      className="au-cmdk"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
          onOpenChange(false);
        }
      }}
    >
      <div ref={panelRef} className="au-cmdk__panel" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        <div className="au-cmdk__bar">
          <span className="au-cmdk__prompt" aria-hidden="true" />
          <input
            className="au-cmdk__input"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-label={placeholder}
            aria-activedescendant={results.length ? `${uid}-opt-${current}` : undefined}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
          />
        </div>
        <ul ref={listRef} className="au-cmdk__list" id={listId} role="listbox" aria-label="Results">
          {results.length === 0 ? (
            <li className="au-cmdk__empty" role="presentation">
              {emptyLabel}
            </li>
          ) : (
            results.map((item, index) => {
              const showGroup = item.group !== lastGroup && item.group !== undefined;
              lastGroup = item.group;
              const shortcut = typeof item.shortcut === "string" ? [item.shortcut] : item.shortcut;
              return (
                <Row key={item.id} id={`${uid}-opt-${index}`} item={item} group={showGroup ? item.group : undefined} selected={index === current} shortcut={shortcut} onHover={() => setActive(index)} onRun={() => run(item)} />
              );
            })
          )}
        </ul>
        <div className="au-cmdk__footer">
          <span>
            <Kbd>{"↑"}</Kbd>
            <Kbd>{"↓"}</Kbd> navigate
          </span>
          <span>
            <Kbd>Enter</Kbd> open
          </span>
          <span>
            <Kbd>Esc</Kbd> close
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Row({ id, item, group, selected, shortcut, onHover, onRun }: { id: string; item: CommandItem; group: string | undefined; selected: boolean; shortcut: string[] | undefined; onHover: () => void; onRun: () => void }) {
  return (
    <>
      {group ? (
        <li className="au-cmdk__group" role="presentation">
          {group}
        </li>
      ) : null}
      {/* Options are not focusable by design: the combobox input keeps focus (aria-activedescendant). */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events */}
      <li id={id} role="option" aria-selected={selected} aria-disabled={item.disabled ? true : undefined} className="au-cmdk__item" onMouseMove={onHover} onClick={onRun}>
        <span className="au-cmdk__item-main">
          <span className="au-cmdk__item-title">{item.title}</span>
          {item.hint ? <span className="au-cmdk__item-hint">{item.hint}</span> : null}
        </span>
        <span className="au-cmdk__item-end">
          {shortcut ? <KbdSeq keys={shortcut} /> : null}
          <span className="au-cmdk__arrow" aria-hidden="true" />
        </span>
      </li>
    </>
  );
}
