import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { Dialog, Button, Input, FormField, Kbd, useHotkeys, setThemePreference, getResolvedTheme, type CommandItem } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { useAgents } from "@/api/queries";
import { CommandMenu } from "./CommandMenu";
import { NewAgentDialog } from "./NewAgentDialog";
import { platformActive, platformLink } from "@/lib/config";
import { useAuth } from "./auth";
import type { AgentTemplate } from "@/spec/templates";

export interface ShortcutHelp {
  keys: string[];
  label: string;
  group: string;
}

interface Registration {
  items: CommandItem[];
  shortcuts: ShortcutHelp[];
}

interface CommandsApi {
  openPalette: () => void;
  openHelp: () => void;
  openNewAgent: (template?: AgentTemplate["id"]) => void;
  openGoToRun: () => void;
  register: (owner: string, registration: Registration) => () => void;
}

const CommandsContext = createContext<CommandsApi | null>(null);

export const NAV_SHORTCUTS: { keys: [string, string]; path: string; label: string; hint: string }[] = [
  { keys: ["g", "a"], path: "/agents", label: "Agents", hint: "Spec agents and code projects" },
  { keys: ["g", "c"], path: "/projects", label: "Projects", hint: "Uploaded code projects" },
  { keys: ["g", "r"], path: "/runs", label: "Runs", hint: "Every run, newest first" },
  { keys: ["g", "p"], path: "/approvals", label: "Approvals", hint: "Decisions waiting for a person" },
  { keys: ["g", "t"], path: "/tools", label: "Tools", hint: "Tools and secrets" },
  { keys: ["g", "m"], path: "/models", label: "Models", hint: "Model aliases and budgets" },
  { keys: ["g", "i"], path: "/about", label: "About", hint: "Version and known limitations" },
];

const GLOBAL_SHORTCUTS: ShortcutHelp[] = [
  { keys: ["Ctrl", "K"], label: "Open the command palette", group: "Everywhere" },
  { keys: ["?"], label: "Show this sheet", group: "Everywhere" },
  { keys: ["/"], label: "Focus the search field", group: "Everywhere" },
  ...NAV_SHORTCUTS.map((n) => ({ keys: ["G", n.keys[1].toUpperCase()], label: `Go to ${n.label}`, group: "Go to" })),
];

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!target.closest(".cm-editor");
}

export function CommandsProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const { logout, user } = useAuth();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [newAgent, setNewAgent] = useState<{ open: boolean; template: AgentTemplate["id"] }>({ open: false, template: "blank" });
  const [goToRunOpen, setGoToRunOpen] = useState(false);
  const [registrations, setRegistrations] = useState<Record<string, Registration>>({});
  const agents = useAgents();
  const recent = useQuery({ queryKey: ["runs", { palette: true }], queryFn: () => api.runs.list({ limit: 40 }), staleTime: 15_000, enabled: !!user });

  const register = useCallback((owner: string, registration: Registration) => {
    setRegistrations((prev) => ({ ...prev, [owner]: registration }));
    return () =>
      setRegistrations((prev) => {
        const { [owner]: _removed, ...rest } = prev;
        void _removed;
        return rest;
      });
  }, []);

  const api_ = useMemo<CommandsApi>(
    () => ({
      openPalette: () => setPaletteOpen(true),
      openHelp: () => setHelpOpen(true),
      openNewAgent: (template = "blank") => setNewAgent({ open: true, template }),
      openGoToRun: () => setGoToRunOpen(true),
      register,
    }),
    [register],
  );

  // `?` opens the sheet. The palette hotkey (Ctrl/Cmd+K) is handled by the kit's CommandPalette itself.
  useHotkeys({ "?": () => setHelpOpen(true), "shift+/": () => setHelpOpen(true) });

  // `g` then a letter.
  const pending = useRef<{ at: number } | null>(null);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.ctrlKey || event.metaKey || event.altKey || isTypingTarget(event.target)) return;
      if (document.querySelector("[role='dialog'][aria-modal='true'], [role='alertdialog']")) return;
      const key = event.key.toLowerCase();
      const now = Date.now();
      if (pending.current && now - pending.current.at < 1200) {
        pending.current = null;
        const target = NAV_SHORTCUTS.find((n) => n.keys[1] === key);
        if (target) {
          event.preventDefault();
          navigate(target.path);
        }
        return;
      }
      if (key === "g" && !event.shiftKey) pending.current = { at: now };
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navigate]);

  const items = useMemo<CommandItem[]>(() => {
    const out: CommandItem[] = [];
    for (const n of NAV_SHORTCUTS) {
      out.push({ id: `go:${n.path}`, title: n.label, hint: n.hint, group: "Go to", shortcut: ["G", n.keys[1].toUpperCase()], keywords: ["page", "open", "go"], onSelect: () => navigate(n.path) });
    }
    if (platformActive()) {
      const open = (path: string) => () => window.location.assign(platformLink(path));
      out.push(
        { id: "platform:home", title: "Atliq AI home", hint: "Both products on one page", group: "Products", keywords: ["platform", "home", "overview"], onSelect: open("/") },
        { id: "platform:rag", title: "Enterprise RAG", hint: "Pipelines and documents", group: "Products", keywords: ["rag", "knowledge", "pipelines", "explorer"], onSelect: open("/rag/ui/pipelines") },
        { id: "platform:rag-queries", title: "Enterprise RAG: query log", hint: "What was asked and what came back", group: "Products", keywords: ["rag", "queries", "log", "search"], onSelect: open("/rag/ui/queries") },
      );
    }
    for (const reg of Object.values(registrations)) out.push(...reg.items);
    out.push(
      { id: "act:new-agent", title: "New agent", hint: "Start from a template", group: "Actions", keywords: ["create", "add"], onSelect: () => setNewAgent({ open: true, template: "blank" }) },
      { id: "act:go-run", title: "Go to a run by id", hint: "Paste a run id", group: "Actions", keywords: ["run", "open", "find"], onSelect: () => setGoToRunOpen(true) },
      { id: "act:upload", title: "Upload project", hint: "A zip with atliq.toml", group: "Actions", keywords: ["code", "deploy"], onSelect: () => navigate("/projects?upload=1") },
      { id: "act:tool", title: "New tool", hint: "Register a REST, MCP or knowledge tool", group: "Actions", keywords: ["create", "add"], onSelect: () => navigate("/tools?new=1") },
      { id: "act:theme", title: "Toggle theme", hint: "Switch between light and dark", group: "Actions", keywords: ["dark", "light", "appearance"], onSelect: () => setThemePreference(getResolvedTheme() === "dark" ? "light" : "dark") },
      { id: "act:help", title: "Keyboard shortcuts", hint: "Show the shortcut sheet", group: "Actions", shortcut: "?", onSelect: () => setHelpOpen(true) },
      { id: "act:logout", title: "Sign out", group: "Actions", onSelect: () => void logout().then(() => navigate("/login")) },
    );
    for (const a of agents.data ?? []) {
      out.push({
        id: `agent:${a.id}`,
        title: a.name,
        hint: `${a.id} · ${a.source === "spec" ? "open in the editor" : "code project"}`,
        group: "Agents",
        keywords: [a.id, "agent", "edit"],
        onSelect: () => navigate(a.source === "spec" ? `/agents/${encodeURIComponent(a.id)}/edit` : `/projects/${encodeURIComponent(a.project_id ?? a.id)}`),
      });
    }
    for (const r of recent.data?.data ?? []) {
      out.push({ id: `run:${r.id}`, title: r.id, hint: `${r.agent_id} · ${r.status.replace("_", " ")}`, group: "Recent runs", keywords: ["run", r.agent_id, r.status], onSelect: () => navigate(`/runs/${encodeURIComponent(r.id)}`) });
    }
    return out;
  }, [registrations, agents.data, recent.data, navigate, logout]);

  const shortcuts = useMemo(() => [...GLOBAL_SHORTCUTS, ...Object.values(registrations).flatMap((r) => r.shortcuts)], [registrations]);

  return (
    <CommandsContext.Provider value={api_}>
      {children}
      <CommandMenu open={paletteOpen} onOpenChange={setPaletteOpen} items={items} placeholder="Jump to a page, agent or run, or run an action" label="Command palette" emptyLabel="Nothing matches. Try an agent name or a run id." />
      <ShortcutSheet open={helpOpen} onClose={() => setHelpOpen(false)} shortcuts={shortcuts} />
      <NewAgentDialog open={newAgent.open} initialTemplate={newAgent.template} onClose={() => setNewAgent((s) => ({ ...s, open: false }))} />
      <GoToRunDialog open={goToRunOpen} onClose={() => setGoToRunOpen(false)} />
    </CommandsContext.Provider>
  );
}

export function useCommands(): CommandsApi {
  const ctx = useContext(CommandsContext);
  if (!ctx) throw new Error("useCommands must be used inside CommandsProvider");
  return ctx;
}

/** Registers palette commands and shortcut-sheet entries while the calling page is mounted. */
export function useRegisterCommands(owner: string, items: CommandItem[], shortcuts: ShortcutHelp[] = []): void {
  const { register } = useCommands();
  useEffect(() => register(owner, { items, shortcuts }), [register, owner, items, shortcuts]);
}

function ShortcutSheet({ open, onClose, shortcuts }: { open: boolean; onClose: () => void; shortcuts: ShortcutHelp[] }) {
  const groups = useMemo(() => {
    const map = new Map<string, ShortcutHelp[]>();
    for (const s of shortcuts) map.set(s.group, [...(map.get(s.group) ?? []), s]);
    return [...map.entries()];
  }, [shortcuts]);
  return (
    <Dialog open={open} onClose={onClose} title="Keyboard shortcuts" eyebrow="Help" size="md" description="Shortcuts that work while no text field has focus. On macOS, Ctrl reads Cmd.">
      <div className="cx-shortcuts">
        {groups.map(([group, list]) => (
          <section key={group} aria-label={group}>
            <h3 className="cx-shortcuts__group">{group}</h3>
            <dl className="cx-shortcuts__list">
              {list.map((s) => (
                <div key={`${group}:${s.label}:${s.keys.join("+")}`} className="cx-shortcuts__row">
                  <dt>{s.label}</dt>
                  <dd>
                    {s.keys.map((k, i) => (
                      <span key={i}>
                        {i > 0 ? <span className="au-muted"> then </span> : null}
                        <Kbd>{k}</Kbd>
                      </span>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}

function GoToRunDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const [value, setValue] = useState("");
  const trimmed = value.trim();
  const valid = /^run_[0-9A-Za-z]{6,}$/.test(trimmed);
  useEffect(() => {
    if (open) setValue("");
  }, [open]);
  const go = () => {
    if (!valid) return;
    onClose();
    navigate(`/runs/${encodeURIComponent(trimmed)}`);
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Go to a run"
      eyebrow="Runs"
      description="Paste a run id. Ids start with run_."
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={go} disabled={!valid}>Open run</Button>
        </>
      }
    >
      <FormField label="Run id" error={trimmed && !valid ? "Run ids look like run_01J9X4K2Q7ZB3M5T8WYN6D0HAE." : undefined}>
        <Input
          mono
          value={value}
          placeholder="run_01J9X4K2Q7..."
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") go();
          }}
        />
      </FormField>
    </Dialog>
  );
}
