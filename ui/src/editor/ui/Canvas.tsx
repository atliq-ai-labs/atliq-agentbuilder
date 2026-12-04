import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type NodeTypes,
  type OnNodesChange,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { Chip, type StatusKey } from "@atliq/ui";
import type { GraphEdge } from "../../spec/graph";
import { isStepType, type Position, type StepType } from "../../spec/types";
import type { GraphModel } from "../model";
import { StepNodeMemo, type StepFlowNode, type StepNodeData } from "./StepNode";

export const STEP_DRAG_TYPE = "application/x-atliq-step";

export interface CanvasHandle {
  fitView: () => void;
  /** The flow-space point at the middle of the visible canvas. */
  center: () => Position;
  focusNode: (id: string) => void;
}

export interface CanvasProps {
  model: GraphModel;
  positions: Record<string, Position>;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onMoved: (positions: Record<string, Position>) => void;
  onConnect: (source: string, handle: string, target: string) => void;
  onDeleteNode: (id: string) => void;
  onDeleteEdge: (edge: GraphEdge) => void;
  onDuplicateNode: (id: string) => void;
  onDropStep: (type: StepType, position: Position) => void;
  /** Error and warning counts per step id. */
  problems: Record<string, { errors: number; warnings: number }>;
  statuses?: Record<string, StatusKey>;
  executingId?: string | null;
  readOnly?: boolean;
  onAutoLayout: () => void;
  /** Bumps to refit the view (agent loaded, layout applied). */
  fitKey: number;
  /** Pans to a step (after it was added) when it is not fully in view; the zoom is kept. */
  reveal?: { id: string; n: number };
}

/** The smallest zoom a fit may choose: below this node text stops being readable. */
const READABLE_ZOOM = 0.6;
const FIT_PAD = 32;
const REVEAL_MARGIN = 24;

const nodeTypes: NodeTypes = { step: StepNodeMemo as unknown as NodeTypes["step"] };
const SNAP: [number, number] = [16, 16];

function CanvasInner(props: CanvasProps, ref: React.ForwardedRef<CanvasHandle>) {
  const { model, positions, selectedId, onSelect, onMoved, onConnect, onDeleteNode, onDeleteEdge, onDuplicateNode, onDropStep, problems, statuses, executingId, readOnly, onAutoLayout, fitKey, reveal } = props;
  const flow = useReactFlow();
  const wrapper = useRef<HTMLDivElement>(null);
  const [snap, setSnap] = useState(true);
  // the minimap would cover half of a phone canvas: off there until asked for
  const [showMap, setShowMap] = useState(() => !window.matchMedia("(max-width: 900px)").matches);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);

  const desired = useMemo<StepFlowNode[]>(
    () =>
      model.nodes.map((n) => ({
        id: n.id,
        type: "step" as const,
        position: positions[n.id] ?? { x: 0, y: 0 },
        draggable: !readOnly,
        selected: n.id === selectedId,
        data: {
          step: n.step,
          subtitle: n.subtitle,
          isStart: n.isStart,
          errors: problems[n.id]?.errors ?? 0,
          warnings: problems[n.id]?.warnings ?? 0,
          status: statuses?.[n.id],
          executing: executingId === n.id,
          onSelect: (id: string) => onSelect(id),
          selected: n.id === selectedId,
          linked: model.edges.filter((e) => e.source === n.id && e.label).map((e) => e.handle),
        } satisfies StepNodeData,
      })),
    [model.nodes, model.edges, positions, selectedId, problems, statuses, executingId, readOnly, onSelect],
  );

  const [nodes, setNodes, onNodesChangeBase] = useNodesState<StepFlowNode>(desired);
  useEffect(() => {
    setNodes((prev) =>
      desired.map((d) => {
        const old = prev.find((p) => p.id === d.id);
        // keep the live position of a node that is being dragged
        return old?.dragging ? { ...d, position: old.position, dragging: true } : d;
      }),
    );
  }, [desired, setNodes]);

  // selection is owned by the URL: ignore xyflow's own select changes
  const onNodesChange = useCallback<OnNodesChange<StepFlowNode>>(
    (changes) => {
      for (const c of changes.getByType("select")) changes.remove(c);
      onNodesChangeBase(changes);
    },
    [onNodesChangeBase],
  );

  const edges = useMemo<Edge[]>(
    () =>
      model.edges.map((e) => {
        const id = e.id;
        return {
          id,
          source: e.source,
          sourceHandle: e.handle,
          target: e.target,
          targetHandle: "in",
          type: "smoothstep",
          label: e.label && e.label !== "approved" ? e.label : e.label,
          selected: id === selectedEdge,
          className: e.implicit ? "cx-edge cx-edge--implicit" : "cx-edge",
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
          interactionWidth: 18,
          data: { edge: e },
          ariaLabel: `${e.source} to ${e.target}${e.label ? ` (${e.label})` : ""}${e.implicit ? ", implied by step order" : ""}`,
        } satisfies Edge;
      }),
    [model.edges, selectedEdge],
  );

  /** Fits the whole graph with padding; a graph too wide to read is shown at a readable zoom from its left edge. */
  const fitReadable = useCallback(
    (duration: number) => {
      const el = wrapper.current;
      const nodes = flow.getNodes();
      if (!el || nodes.length === 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const box = flow.getNodesBounds(nodes);
      const fit = Math.min((rect.width - 2 * FIT_PAD) / box.width, (rect.height - 2 * FIT_PAD) / box.height);
      const zoom = Math.min(1, Math.max(READABLE_ZOOM, fit));
      const x = box.width * zoom + 2 * FIT_PAD <= rect.width ? (rect.width - box.width * zoom) / 2 - box.x * zoom : FIT_PAD - box.x * zoom;
      const y = box.height * zoom + 2 * FIT_PAD <= rect.height ? (rect.height - box.height * zoom) / 2 - box.y * zoom : FIT_PAD - box.y * zoom;
      void flow.setViewport({ x, y, zoom }, { duration });
    },
    [flow],
  );

  /** Pans to a node, keeping the zoom (but never below a readable one), unless it is already fully visible. */
  const panTo = useCallback(
    (id: string, always: boolean) => {
      const el = wrapper.current;
      const n = flow.getNode(id);
      if (!el || !n) return;
      const w = n.measured?.width ?? 248;
      const h = n.measured?.height ?? 120;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const v = flow.getViewport();
      const left = n.position.x * v.zoom + v.x;
      const top = n.position.y * v.zoom + v.y;
      const inside = left >= REVEAL_MARGIN && top >= REVEAL_MARGIN && left + w * v.zoom <= rect.width - REVEAL_MARGIN && top + h * v.zoom <= rect.height - REVEAL_MARGIN;
      if (inside && !always) return;
      void flow.setCenter(n.position.x + w / 2, n.position.y + h / 2, { zoom: Math.min(1.6, Math.max(v.zoom, READABLE_ZOOM)), duration: 200 });
    },
    [flow],
  );

  useImperativeHandle(
    ref,
    () => ({
      fitView: () => fitReadable(160),
      center: () => {
        const r = wrapper.current?.getBoundingClientRect();
        return r ? flow.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) : { x: 0, y: 0 };
      },
      focusNode: (id: string) => panTo(id, true),
    }),
    [flow, fitReadable, panTo],
  );

  // Fit once the nodes have been measured, and again only when asked to (fitKey). Selecting a step re-renders
  // the nodes (and may resize the side panel); that must not throw away the user's zoom and pan.
  const measured = useNodesInitialized();
  const fitted = useRef<number | null>(null);
  useEffect(() => {
    if (!measured || fitted.current === fitKey) return;
    fitted.current = fitKey;
    const t = setTimeout(() => fitReadable(0), 30);
    return () => clearTimeout(t);
  }, [fitKey, measured, fitReadable]);

  useEffect(() => {
    if (!reveal || reveal.n === 0) return;
    const t = setTimeout(() => panTo(reveal.id, false), 120);
    return () => clearTimeout(t);
  }, [reveal, panTo]);

  const isValidConnection = useCallback((c: Connection | Edge) => !!c.source && !!c.target && c.source !== c.target, []);

  const handleConnect = useCallback(
    (c: Connection) => {
      if (readOnly || !c.source || !c.target || !c.sourceHandle) return;
      onConnect(c.source, c.sourceHandle, c.target);
    },
    [onConnect, readOnly],
  );

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (readOnly) return;
    const target = e.target as HTMLElement;
    if (target.closest("input, textarea, select, [contenteditable='true'], .cm-editor")) return;
    if ((e.key === "Delete" || e.key === "Backspace") && (selectedEdge || selectedId)) {
      e.preventDefault();
      if (selectedEdge) {
        const edge = model.edges.find((x) => x.id === selectedEdge);
        if (edge) onDeleteEdge(edge);
        setSelectedEdge(null);
      } else if (selectedId) onDeleteNode(selectedId);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d" && selectedId) {
      e.preventDefault();
      onDuplicateNode(selectedId);
    } else if (e.key === "Escape") {
      setSelectedEdge(null);
      onSelect(null);
    }
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (readOnly) return;
    if (e.dataTransfer.types.includes(STEP_DRAG_TYPE)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (readOnly) return;
    const type = e.dataTransfer.getData(STEP_DRAG_TYPE);
    if (!isStepType(type)) return;
    e.preventDefault();
    const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    onDropStep(type, { x: p.x - 124, y: p.y - 40 });
  };

  return (
    // The wrapper only listens for the canvas shortcuts (delete, duplicate, escape) that bubble up from the flow.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div ref={wrapper} className="cx-flow" role="group" aria-label="Workflow canvas" data-testid="canvas" onKeyDown={onKeyDown} onDragOver={onDragOver} onDrop={onDrop}>
      <ReactFlow<StepFlowNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onConnect={handleConnect}
        isValidConnection={isValidConnection}
        onNodeClick={(_e, n) => {
          setSelectedEdge(null);
          onSelect(n.id);
        }}
        onEdgeClick={(_e, edge) => {
          setSelectedEdge(edge.id);
          onSelect(null);
        }}
        onPaneClick={() => {
          setSelectedEdge(null);
          onSelect(null);
        }}
        onNodeDragStop={(_e, _n, dragged) => {
          const moved: Record<string, Position> = {};
          for (const d of dragged) moved[d.id] = { x: d.position.x, y: d.position.y };
          onMoved(moved);
        }}
        snapToGrid={snap}
        snapGrid={SNAP}
        deleteKeyCode={null}
        selectionKeyCode={null}
        multiSelectionKeyCode={null}
        nodesFocusable={false}
        edgesFocusable={false}
        nodesConnectable={!readOnly}
        elementsSelectable
        minZoom={0.25}
        maxZoom={1.6}
        zoomOnDoubleClick={false}
        defaultEdgeOptions={{ type: "smoothstep" }}
        connectionRadius={28}
        aria-label="Workflow canvas"
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.5} />
        <Controls position="bottom-left" showInteractive={false} onFitView={() => fitReadable(160)} aria-label="Canvas zoom" />
        {showMap ? <MiniMap position="bottom-right" pannable zoomable ariaLabel="Workflow minimap" nodeStrokeWidth={2} nodeColor="var(--au-fg-3)" nodeStrokeColor="var(--au-fg)" maskColor="var(--au-scrim)" /> : null}
        <Panel position="top-right" className="cx-flow__panel">
          <Chip pressed={snap} onPressedChange={setSnap}>
            Snap
          </Chip>
          <Chip pressed={showMap} onPressedChange={setShowMap}>
            Minimap
          </Chip>
          <Chip pressed={false} onClick={onAutoLayout} disabled={readOnly}>
            Auto-layout
          </Chip>
        </Panel>
      </ReactFlow>
      {model.nodes.length === 0 ? (
        <div className="cx-flow__empty" role="note">
          <strong>An empty workflow</strong>
          <span>Drag a step from the palette, or click one to add it.</span>
        </div>
      ) : null}
    </div>
  );
}

const CanvasWithRef = forwardRef(CanvasInner);

export const Canvas = forwardRef<CanvasHandle, CanvasProps>(function Canvas(props, ref) {
  return (
    <ReactFlowProvider>
      <CanvasWithRef {...props} ref={ref} />
    </ReactFlowProvider>
  );
});
