import dagre from "@dagrejs/dagre";
import { edgesOfDocument, outputHandles, type GraphEdge } from "../spec/graph";
import { asRecord, isStepType, stepsOf, type Position, type Step, type StepType } from "../spec/types";
import { inlineJson } from "../lib/format";

export const NODE_WIDTH = 248;
export const NODE_BASE_HEIGHT = 92;
export const HANDLE_ROW = 26;

export interface NodeModel {
  id: string;
  type: StepType;
  index: number;
  title: string;
  subtitle: string;
  isStart: boolean;
  step: Step;
}

export interface GraphModel {
  nodes: NodeModel[];
  edges: GraphEdge[];
  start: string | null;
  /** Positions stored in `spec.ui.positions`. */
  stored: Record<string, Position>;
}

/** One line that says what a step does, for the canvas node. */
export function describeStep(step: Step): string {
  const oneLine = (s: unknown, max = 64) => {
    const text = typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  switch (step.type) {
    case "llm":
    case "agent":
      return oneLine(step.prompt) || "No prompt yet";
    case "tool":
      return step.tool ? String(step.tool) : "Choose a tool";
    case "branch": {
      const n = Array.isArray(step.cases) ? step.cases.length : 0;
      return `${n} case${n === 1 ? "" : "s"} and a default`;
    }
    case "approval":
      return oneLine(step.title) || "Approval";
    case "end":
      return step.output === undefined || step.output === null ? "No output" : inlineJson(step.output, 60);
  }
}

export function buildModel(json: unknown): GraphModel {
  const root = asRecord(json);
  const spec = asRecord(root?.spec);
  const workflow = asRecord(spec?.workflow);
  const steps = stepsOf(json).filter((s) => isStepType(s.type) && typeof s.id === "string" && s.id);
  const start = typeof workflow?.start === "string" && workflow.start ? workflow.start : null;
  const positions = asRecord(asRecord(spec?.ui)?.positions) ?? {};
  const stored: Record<string, Position> = {};
  for (const [id, p] of Object.entries(positions)) {
    const rec = asRecord(p);
    if (rec && typeof rec.x === "number" && typeof rec.y === "number") stored[id] = { x: rec.x, y: rec.y };
  }
  return {
    nodes: steps.map((step, index) => ({ id: String(step.id), type: step.type, index, title: String(step.id), subtitle: describeStep(step), isStart: String(step.id) === start, step })),
    edges: edgesOfDocument(json).filter((e) => steps.some((s) => s.id === e.target)),
    start,
    stored,
  };
}

/** Rendered height of a node: a title, up to three lines of subtitle, a footer for the start tag and a row per extra output. */
export function nodeHeight(step: Step, extra?: { subtitle?: string; isStart?: boolean }): number {
  const handles = outputHandles(step).length;
  const byHandles = NODE_BASE_HEIGHT + Math.max(0, handles - 1) * HANDLE_ROW;
  if (!extra) return byHandles;
  const lines = Math.min(3, Math.max(1, Math.ceil((extra.subtitle ?? "").length / SUBTITLE_CHARS_PER_LINE)));
  const byText = NODE_CHROME_HEIGHT + lines * SUBTITLE_LINE_HEIGHT + (extra.isStart ? NODE_FOOT_HEIGHT : 0);
  return Math.max(byHandles, byText);
}

const SUBTITLE_CHARS_PER_LINE = 34;
const SUBTITLE_LINE_HEIGHT = 16;
const NODE_CHROME_HEIGHT = 81;
const NODE_FOOT_HEIGHT = 36;
const NODE_GAP = 36;

function heightOf(n: NodeModel): number {
  return nodeHeight(n.step, { subtitle: n.subtitle, isStart: n.isStart });
}

/** A left-to-right layered layout of every node (used for nodes without a stored position). */
export function autoLayout(model: GraphModel): Record<string, Position> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: NODE_GAP + 8, ranksep: 72, marginx: 24, marginy: 24 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of model.nodes) g.setNode(n.id, { width: NODE_WIDTH, height: heightOf(n) });
  for (const e of model.edges) if (g.hasNode(e.source) && g.hasNode(e.target)) g.setEdge(e.source, e.target);
  dagre.layout(g);
  const out: Record<string, Position> = {};
  for (const n of model.nodes) {
    const p = g.node(n.id) as { x: number; y: number } | undefined;
    if (p) out[n.id] = { x: Math.round(p.x - NODE_WIDTH / 2), y: Math.round(p.y - heightOf(n) / 2) };
  }
  return out;
}

interface Box {
  x: number;
  y: number;
  h: number;
}

function overlaps(a: Box, b: Box): boolean {
  return Math.abs(a.x - b.x) < NODE_WIDTH + 16 && a.y < b.y + b.h + NODE_GAP / 2 && b.y < a.y + a.h + NODE_GAP / 2;
}

/** Moves `box` down until it no longer overlaps any of `placed`. */
function clearOf(box: Box, placed: Box[]): Box {
  const out = { ...box };
  for (let i = 0; i < 200; i++) {
    const hit = placed.find((p) => overlaps(out, p));
    if (!hit) break;
    out.y = hit.y + hit.h + NODE_GAP;
  }
  return out;
}

/** Stored positions where they exist, the auto layout elsewhere, and no two nodes on top of each other. */
export function resolvePositions(model: GraphModel): Record<string, Position> {
  const missing = model.nodes.some((n) => !model.stored[n.id]);
  const layout = missing ? autoLayout(model) : {};
  const out: Record<string, Position> = {};
  const placed: Box[] = [];
  for (const n of model.nodes) {
    const s = model.stored[n.id];
    if (!s) continue;
    out[n.id] = s;
    placed.push({ ...s, h: heightOf(n) });
  }
  for (const n of model.nodes) {
    if (out[n.id]) continue;
    const at = layout[n.id] ?? { x: 0, y: 0 };
    const box = clearOf({ ...at, h: heightOf(n) }, placed);
    out[n.id] = { x: box.x, y: box.y };
    placed.push(box);
  }
  return out;
}

/** A free spot to the right of a node (or the top-left origin) for click-to-add. */
export function spotAfter(positions: Record<string, Position>, afterId: string | null, nodes: NodeModel[]): Position {
  const height = (id: string) => {
    const n = nodes.find((x) => x.id === id);
    return n ? heightOf(n) : NODE_BASE_HEIGHT;
  };
  const placed: Box[] = Object.entries(positions).map(([id, p]) => ({ ...p, h: height(id) }));
  const base = afterId && positions[afterId] ? { x: positions[afterId].x + NODE_WIDTH + 80, y: positions[afterId].y } : { x: 40, y: 40 };
  const box = clearOf({ ...base, h: NODE_BASE_HEIGHT + 24 }, placed);
  return { x: box.x, y: box.y };
}
