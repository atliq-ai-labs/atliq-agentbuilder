// Edits of the agent document as text. The YAML is the single source of truth: every canvas and form edit is an
// operation `(text) => text` applied to a parsed `yaml` Document, so comments, ordering and block styles that an
// operation does not touch survive. Operations refuse to edit text that does not parse and return it unchanged.
import { Document, isMap, isScalar, isSeq, parseDocument, Scalar, visit, type Node, type YAMLMap, type YAMLSeq } from "yaml";
import { caseIndexOf, HANDLE_DEFAULT, HANDLE_NEXT, HANDLE_REJECT } from "../spec/graph";
import { asRecord, API_VERSION, type Position, type StepType } from "../spec/types";

export interface YamlProblem {
  message: string;
  /** 1-based line and column of the start. */
  line: number;
  col: number;
  from: number;
  to: number;
}

export interface ParsedText {
  doc: Document.Parsed;
  /** The document as plain data, or null when it does not parse. */
  json: unknown;
  problems: YamlProblem[];
  ok: boolean;
}

const OPTIONS = { lineWidth: 0, minContentWidth: 0, indent: 2, indentSeq: true, flowCollectionPadding: false } as const;

/** 1-based line and column of a character offset. */
export function lineColAt(text: string, offset: number): { line: number; col: number } {
  const end = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lastBreak = -1;
  for (let i = text.indexOf("\n"); i >= 0 && i < end; i = text.indexOf("\n", i + 1)) {
    line += 1;
    lastBreak = i;
  }
  return { line, col: end - lastBreak };
}

export function parseText(text: string): ParsedText {
  const doc = parseDocument(text, { prettyErrors: false, strict: false, uniqueKeys: true });
  // without prettyErrors the parser gives offsets only: work the line out from them
  const problems: YamlProblem[] = doc.errors.map((e) => {
    const at = lineColAt(text, e.pos[0]);
    return {
      message: e.message.replace(/\s+at line \d+, column \d+[\s\S]*$/, ""),
      line: at.line,
      col: at.col,
      from: e.pos[0],
      to: Math.max(e.pos[0], e.pos[1]),
    };
  });
  let json: unknown = null;
  if (!problems.length) {
    try {
      json = doc.toJS({ maxAliasCount: 100 });
    } catch (e) {
      problems.push({ message: e instanceof Error ? e.message : "The document could not be read", line: 1, col: 1, from: 0, to: 0 });
    }
  }
  return { doc, json, problems, ok: problems.length === 0 };
}

export function stringifyDoc(doc: Document): string {
  return doc.toString(OPTIONS);
}

const ROOT_ORDER = ["apiVersion", "kind", "metadata", "spec"];
const META_ORDER = ["id", "name", "description"];
const SPEC_ORDER = ["model", "instructions", "input_schema", "tools", "limits", "budget", "guardrails", "approvals", "workflow", "ui"];
const STEP_ORDER = ["id", "type", "title", "prompt", "system", "model", "tool", "args", "tools", "max_iterations", "history", "output", "cases", "default", "summary", "payload", "editable", "policy", "timeout_s", "retry", "on_error", "approval", "next", "on_reject"];

function ordered(value: unknown, priority: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value as Record<string, unknown>;
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of priority) if (key in rec) out[key] = rec[key];
  for (const key of Object.keys(rec)) if (!(key in out)) out[key] = rec[key];
  return out;
}

/** The service stores documents as JSON, which loses key order: put the keys back in the order people write them. */
export function canonicalOrder(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const root = ordered(value, ROOT_ORDER);
  if (root.metadata) root.metadata = ordered(root.metadata, META_ORDER);
  if (root.spec && typeof root.spec === "object") {
    const spec = ordered(root.spec, SPEC_ORDER);
    const workflow = spec.workflow;
    if (workflow && typeof workflow === "object" && !Array.isArray(workflow)) {
      const w = ordered(workflow, ["start", "steps"]);
      if (Array.isArray(w.steps)) w.steps = w.steps.map((s) => ordered(s, STEP_ORDER));
      spec.workflow = w;
    }
    root.spec = spec;
  }
  return root;
}

/** A document as YAML text (used for documents that arrive as JSON from the service). */
export function toYamlText(value: unknown): string {
  const doc = new Document(canonicalOrder(value));
  visit(doc, {
    Map(_k, node) {
      flowIfSmall(node);
    },
    Seq(_k, node) {
      flowIfSmall(node);
    },
    Scalar(_k, node) {
      if (typeof node.value === "string" && node.value.includes("\n")) node.type = Scalar.BLOCK_LITERAL;
    },
  });
  return stringifyDoc(doc);
}

function flowIfSmall(node: YAMLMap | YAMLSeq): void {
  const items = node.items as unknown[];
  if (!items.length) return;
  let width = 0;
  for (const item of items) {
    const value = isMap(node) ? (item as { value?: unknown }).value : item;
    const key = isMap(node) ? (item as { key?: unknown }).key : null;
    if (value && typeof value === "object" && !isScalar(value)) return;
    const scalarText = (v: unknown) => (isScalar(v) ? String((v as Scalar).value) : "");
    width += scalarText(key).length + scalarText(value).length + 4;
    if (isScalar(value) && typeof value.value === "string" && value.value.includes("\n")) return;
  }
  if (width <= 56) node.flow = true;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A node for `value`: multi-line strings become block literals, short scalar-only collections stay inline. */
function makeNode(doc: Document, value: unknown): Node {
  const node = doc.createNode(value) as Node;
  visit(node, {
    Map(_k, n) {
      flowIfSmall(n);
    },
    Seq(_k, n) {
      flowIfSmall(n);
    },
    Scalar(_k, n) {
      if (typeof n.value === "string" && n.value.includes("\n")) n.type = Scalar.BLOCK_LITERAL;
    },
  });
  if (isScalar(node) && typeof node.value === "string" && node.value.includes("\n")) node.type = Scalar.BLOCK_LITERAL;
  return node;
}

function edit(text: string, fn: (doc: Document.Parsed) => void): string {
  const { doc, ok } = parseText(text);
  if (!ok) return text;
  const before = stringifyDoc(doc);
  fn(doc);
  const after = stringifyDoc(doc);
  // an operation that changed nothing must not reformat the text the person wrote
  return after === before ? text : after;
}

// ------------------------------------------------------------------------------------------------ lookups

type Path = (string | number)[];

function stepsSeq(doc: Document): YAMLSeq | null {
  const seq = doc.getIn(["spec", "workflow", "steps"], true);
  return isSeq(seq) ? seq : null;
}

function stepIndex(doc: Document, id: string): number {
  const seq = stepsSeq(doc);
  if (!seq) return -1;
  return seq.items.findIndex((item) => isMap(item) && item.get("id") === id);
}

function stepPath(doc: Document, id: string): Path | null {
  const idx = stepIndex(doc, id);
  return idx < 0 ? null : ["spec", "workflow", "steps", idx];
}

export function stepIds(doc: Document): string[] {
  const seq = stepsSeq(doc);
  if (!seq) return [];
  return seq.items.flatMap((item) => (isMap(item) && typeof item.get("id") === "string" ? [item.get("id") as string] : []));
}

/** `llm_1`, `llm_2`, ...: the first id of the type that is not taken. */
export function uniqueStepId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  for (let n = 1; n < 10_000; n++) {
    const id = `${base}_${n}`;
    if (!used.has(id)) return id;
  }
  return `${base}_${Date.now()}`;
}

function pruneEmpty(doc: Document, path: Path, floor: number): void {
  for (let len = path.length; len > floor; len--) {
    const node = doc.getIn(path.slice(0, len), true);
    if ((isMap(node) || isSeq(node)) && node.items.length === 0) doc.deleteIn(path.slice(0, len));
    else break;
  }
}

// ------------------------------------------------------------------------------------------------ generic

/** Sets (or, with `undefined`, removes) a value at a path of the document. Empty parents are pruned. */
export function setPath(text: string, path: Path, value: unknown): string {
  return edit(text, (doc) => {
    if (value === undefined) {
      if (doc.hasIn(path)) {
        doc.deleteIn(path);
        pruneEmpty(doc, path.slice(0, -1), 1);
      }
      return;
    }
    const current = doc.getIn(path);
    const currentJs = isScalar(current) ? (current as Scalar).value : current && typeof (current as { toJSON?: () => unknown }).toJSON === "function" ? (current as { toJSON: () => unknown }).toJSON() : current;
    if (doc.hasIn(path) && deepEqual(currentJs, value)) return;
    doc.setIn(path, makeNode(doc, value));
  });
}

export function deletePath(text: string, path: Path): string {
  return setPath(text, path, undefined);
}

/** Sets a field of one step (`path` is relative to the step). */
export function setStepField(text: string, stepId: string, path: Path, value: unknown): string {
  const { doc, ok } = parseText(text);
  if (!ok) return text;
  const base = stepPath(doc, stepId);
  if (!base) return text;
  return setPath(text, [...base, ...path], value);
}

// ------------------------------------------------------------------------------------------------ steps

export interface NewStepDefaults {
  tool?: string;
  title?: string;
}

function defaultStep(type: StepType, id: string, defaults: NewStepDefaults): Record<string, unknown> {
  switch (type) {
    case "llm":
      return { id, type, prompt: "" };
    case "agent":
      return { id, type, prompt: "", max_iterations: 8 };
    case "tool":
      return { id, type, tool: defaults.tool ?? "", args: {} };
    case "branch":
      return { id, type, cases: [{ when: "{{ true }}", next: "" }] };
    case "approval":
      return { id, type, title: defaults.title ?? "Approval needed", summary: "" };
    case "end":
      return { id, type, output: {} };
  }
}

const SCAFFOLD = (name: string, slug: string) => `apiVersion: ${API_VERSION}
kind: Agent
metadata:
  id: ${slug}
  name: ${JSON.stringify(name)}
spec:
  model: default
  workflow:
    start: ""
    steps: []
`;

/** Adds a step at the end of the workflow. The first step becomes the start step. Returns the new text and id. */
export function addStep(text: string, type: StepType, options: { id?: string; position?: Position; defaults?: NewStepDefaults } = {}): { text: string; id: string } {
  const parsed = parseText(text);
  if (!parsed.ok) return { text, id: "" };
  const taken = stepIds(parsed.doc);
  const id = options.id && !taken.includes(options.id) ? options.id : uniqueStepId(type, taken);
  const next = edit(text, (doc) => {
    const seq = stepsSeq(doc);
    const node = makeNode(doc, defaultStep(type, id, options.defaults ?? {}));
    if (seq) seq.add(node);
    else doc.setIn(["spec", "workflow", "steps"], doc.createNode([defaultStep(type, id, options.defaults ?? {})]));
    const start = doc.getIn(["spec", "workflow", "start"]);
    if (!start) doc.setIn(["spec", "workflow", "start"], id);
  });
  return { text: options.position ? setPositions(next, { [id]: options.position }) : next, id };
}

/** Removes a step and every reference to it (`next`, branch targets, `on_reject`, `start`, its position). */
export function removeStep(text: string, id: string): string {
  return edit(text, (doc) => {
    const idx = stepIndex(doc, id);
    if (idx < 0) return;
    const seq = stepsSeq(doc) as YAMLSeq;
    seq.items.splice(idx, 1);
    for (const item of seq.items) {
      if (!isMap(item)) continue;
      if (item.get("next") === id) item.delete("next");
      if (item.get("on_reject") === id) item.delete("on_reject");
      if (item.get("default") === id) item.delete("default");
      const cases = item.get("cases", true);
      if (isSeq(cases)) for (const c of cases.items) if (isMap(c) && c.get("next") === id) c.set("next", "");
    }
    if (doc.getIn(["spec", "workflow", "start"]) === id) {
      const first = seq.items.find((i) => isMap(i) && typeof i.get("id") === "string");
      if (first && isMap(first)) doc.setIn(["spec", "workflow", "start"], first.get("id"));
      else doc.setIn(["spec", "workflow", "start"], "");
    }
    if (doc.hasIn(["spec", "ui", "positions", id])) {
      doc.deleteIn(["spec", "ui", "positions", id]);
      pruneEmpty(doc, ["spec", "ui", "positions"], 2);
      pruneEmpty(doc, ["spec", "ui"], 1);
    }
  });
}

/** Copies a step to the end of the list under a new id, unconnected, offset from the original. */
export function duplicateStep(text: string, id: string): { text: string; id: string } {
  const parsed = parseText(text);
  if (!parsed.ok) return { text, id: "" };
  const idx = stepIndex(parsed.doc, id);
  if (idx < 0) return { text, id: "" };
  const taken = stepIds(parsed.doc);
  const base = (/^(.*?)(?:_copy(?:_\d+)?)?$/.exec(id)?.[1] ?? id) || id;
  let newId = `${base}_copy`;
  for (let n = 2; taken.includes(newId); n++) newId = `${base}_copy_${n}`;
  const pos = asRecord(asRecord(asRecord(asRecord(parsed.json)?.spec)?.ui)?.positions)?.[id] as Position | undefined;
  const next = edit(text, (doc) => {
    const seq = stepsSeq(doc) as YAMLSeq;
    const original = seq.items[idx] as YAMLMap;
    const copy = original.clone() as YAMLMap;
    copy.set("id", newId);
    copy.delete("next");
    copy.delete("on_reject");
    if (copy.has("default")) copy.delete("default");
    const cases = copy.get("cases", true);
    if (isSeq(cases)) for (const c of cases.items) if (isMap(c)) c.set("next", "");
    seq.add(copy);
  });
  return { text: pos ? setPositions(next, { [newId]: { x: pos.x + 48, y: pos.y + 72 } }) : next, id: newId };
}

/** Renames a step and updates every reference, including `steps.<id>` in templates. */
export function renameStep(text: string, oldId: string, newId: string): string {
  if (!newId || oldId === newId) return text;
  const parsed = parseText(text);
  if (!parsed.ok || stepIds(parsed.doc).includes(newId)) return text;
  return edit(text, (doc) => {
    const idx = stepIndex(doc, oldId);
    if (idx < 0) return;
    const seq = stepsSeq(doc) as YAMLSeq;
    for (const item of seq.items) {
      if (!isMap(item)) continue;
      if (item.get("id") === oldId) item.set("id", newId);
      for (const key of ["next", "on_reject", "default"]) if (item.get(key) === oldId) item.set(key, newId);
      const cases = item.get("cases", true);
      if (isSeq(cases)) for (const c of cases.items) if (isMap(c) && c.get("next") === oldId) c.set("next", newId);
    }
    if (doc.getIn(["spec", "workflow", "start"]) === oldId) doc.setIn(["spec", "workflow", "start"], newId);
    const pos = doc.getIn(["spec", "ui", "positions", oldId], true);
    if (pos) {
      doc.deleteIn(["spec", "ui", "positions", oldId]);
      doc.setIn(["spec", "ui", "positions", newId], pos);
    }
    const dotted = new RegExp(`(\\bsteps\\.)${escapeRegExp(oldId)}(?![A-Za-z0-9_])`, "g");
    const bracket = new RegExp(`(\\bsteps\\[\\s*)(['"])${escapeRegExp(oldId)}\\2`, "g");
    visit(doc, {
      Scalar(_k, node) {
        if (typeof node.value !== "string" || !node.value.includes("{{") || !node.value.includes(oldId)) return;
        const replaced = node.value.replace(dotted, `$1${newId}`).replace(bracket, `$1$2${newId}$2`);
        if (replaced !== node.value) node.value = replaced;
      },
    });
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function setStart(text: string, id: string): string {
  return setPath(text, ["spec", "workflow", "start"], id);
}

// ------------------------------------------------------------------------------------------------ connections

/** Points a handle of `source` at `target`. A handle has one target: connecting again replaces it. */
export function connect(text: string, source: string, handle: string, target: string): string {
  return edit(text, (doc) => {
    const base = stepPath(doc, source);
    if (!base) return;
    const node = doc.getIn(base, true);
    if (!isMap(node)) return;
    const type = node.get("type");
    if (type === "end") return;
    const caseIndex = caseIndexOf(handle);
    if (type === "branch") {
      if (handle === HANDLE_DEFAULT) doc.setIn([...base, "default"], target);
      else if (caseIndex !== null && doc.hasIn([...base, "cases", caseIndex])) doc.setIn([...base, "cases", caseIndex, "next"], target);
      return;
    }
    if (handle === HANDLE_REJECT && type === "approval") doc.setIn([...base, "on_reject"], target);
    else if (handle === HANDLE_NEXT) doc.setIn([...base, "next"], target);
  });
}

/** Removes the connection of a handle. Branch targets are required fields, so they are cleared, not removed. */
export function disconnect(text: string, source: string, handle: string): string {
  return edit(text, (doc) => {
    const base = stepPath(doc, source);
    if (!base) return;
    const node = doc.getIn(base, true);
    if (!isMap(node)) return;
    const caseIndex = caseIndexOf(handle);
    if (node.get("type") === "branch") {
      if (handle === HANDLE_DEFAULT) doc.deleteIn([...base, "default"]);
      else if (caseIndex !== null && doc.hasIn([...base, "cases", caseIndex])) doc.setIn([...base, "cases", caseIndex, "next"], "");
      return;
    }
    if (handle === HANDLE_REJECT) doc.deleteIn([...base, "on_reject"]);
    else if (handle === HANDLE_NEXT) doc.deleteIn([...base, "next"]);
  });
}

// ------------------------------------------------------------------------------------------------ branch cases

export function addCase(text: string, stepId: string, when = "{{ true }}"): string {
  const { doc, ok } = parseText(text);
  if (!ok) return text;
  const base = stepPath(doc, stepId);
  if (!base) return text;
  return edit(text, (d) => {
    const cases = d.getIn([...base, "cases"], true);
    const node = makeNode(d, { when, next: "" });
    if (isSeq(cases)) cases.add(node);
    else d.setIn([...base, "cases"], d.createNode([{ when, next: "" }]));
  });
}

export function removeCase(text: string, stepId: string, index: number): string {
  const { doc, ok } = parseText(text);
  if (!ok) return text;
  const base = stepPath(doc, stepId);
  if (!base) return text;
  return edit(text, (d) => {
    const cases = d.getIn([...base, "cases"], true);
    if (isSeq(cases) && index >= 0 && index < cases.items.length) cases.items.splice(index, 1);
  });
}

export function moveCase(text: string, stepId: string, index: number, delta: -1 | 1): string {
  const { doc, ok } = parseText(text);
  if (!ok) return text;
  const base = stepPath(doc, stepId);
  if (!base) return text;
  return edit(text, (d) => {
    const cases = d.getIn([...base, "cases"], true);
    if (!isSeq(cases)) return;
    const to = index + delta;
    if (index < 0 || to < 0 || index >= cases.items.length || to >= cases.items.length) return;
    const [item] = cases.items.splice(index, 1);
    cases.items.splice(to, 0, item);
  });
}

// ------------------------------------------------------------------------------------------------ positions

/** Stores node positions in `spec.ui.positions` (and nowhere else). */
export function setPositions(text: string, positions: Record<string, Position>): string {
  return edit(text, (doc) => {
    for (const [id, p] of Object.entries(positions)) {
      const x = Math.round(p.x);
      const y = Math.round(p.y);
      const current = doc.getIn(["spec", "ui", "positions", id]);
      const cur = current && typeof (current as { toJSON?: () => unknown }).toJSON === "function" ? asRecord((current as { toJSON: () => unknown }).toJSON()) : null;
      if (cur && cur.x === x && cur.y === y) continue;
      const node = doc.createNode({ x, y }) as YAMLMap;
      node.flow = true;
      doc.setIn(["spec", "ui", "positions", id], node);
    }
  });
}

/** Drops the stored positions (auto-layout then places the nodes again). */
export function clearPositions(text: string): string {
  return edit(text, (doc) => {
    if (doc.hasIn(["spec", "ui", "positions"])) {
      doc.deleteIn(["spec", "ui", "positions"]);
      pruneEmpty(doc, ["spec", "ui"], 1);
    }
  });
}

// ------------------------------------------------------------------------------------------------ offsets

/** The character range of a value in the text, for diagnostics and for jumping to a step. */
export function rangeOfPath(doc: Document.Parsed, path: Path): [number, number] | null {
  const node = doc.getIn(path, true) as Node | undefined;
  const range = node && "range" in node ? (node.range as [number, number, number] | null | undefined) : undefined;
  return range ? [range[0], range[1]] : null;
}

/** Parses a path like `spec.workflow.steps[2].cases[0].when` into keys and indexes. */
export function parseIssuePath(path: string): Path {
  const out: Path = [];
  for (const part of path.split(".")) {
    const m = /^([^[\]]*)((?:\[\d+\])*)$/.exec(part);
    if (!m) {
      out.push(part);
      continue;
    }
    if (m[1]) out.push(m[1]);
    for (const idx of (m[2] ?? "").matchAll(/\[(\d+)\]/g)) out.push(Number(idx[1]));
  }
  return out;
}

/** The range of the closest existing node for an issue path (walks up until a node exists). */
export function rangeOfIssue(doc: Document.Parsed, issuePath: string): [number, number] | null {
  const path = parseIssuePath(issuePath);
  for (let len = path.length; len > 0; len--) {
    const r = rangeOfPath(doc, path.slice(0, len));
    if (r) return r;
  }
  return null;
}

export { SCAFFOLD as scaffoldDocument };
