import { memo, useEffect } from "react";
import { Handle, Position, useUpdateNodeInternals, type Node, type NodeProps } from "@xyflow/react";
import { NodeCard, type StatusKey } from "@atliq/ui";
import { outputHandles } from "../../spec/graph";
import type { Step } from "../../spec/types";
import { HANDLE_ROW, NODE_BASE_HEIGHT } from "../model";

export interface StepNodeData extends Record<string, unknown> {
  step: Step;
  subtitle: string;
  isStart: boolean;
  /** Errors and warnings on this node (from validation). */
  errors: number;
  warnings: number;
  /** Status of the node in a test run. */
  status?: StatusKey;
  executing?: boolean;
  /** Called when the node is activated with Enter or Space or a click. */
  onSelect: (id: string) => void;
  selected: boolean;
  /** Output handles whose edge already carries a label; the port label would only repeat it. */
  linked?: string[];
}

export type StepFlowNode = Node<StepNodeData, "step">;

const FIRST_HANDLE_Y = 60;

/** The y offset of output handle `index` of `count` from the top of the node. */
export function handleOffset(index: number, count: number): number {
  return count === 1 ? NODE_BASE_HEIGHT / 2 : FIRST_HANDLE_Y + index * HANDLE_ROW;
}

function StepNodeView({ id, data }: NodeProps<StepFlowNode>) {
  const { step, subtitle, isStart, errors, warnings, status, executing, onSelect, selected, linked } = data;
  const update = useUpdateNodeInternals();
  const handles = outputHandles(step);
  const signature = handles.map((h) => h.id).join("|");
  useEffect(() => {
    update(id);
  }, [id, signature, update]);

  const problems = errors + warnings;
  const footer =
    isStart || problems > 0 ? (
      <span className="cx-node__foot">
        {isStart ? <span className="cx-node__tag">Start</span> : null}
        {errors > 0 ? (
          <span className="cx-node__tag cx-node__tag--problem" aria-label={`${errors} error${errors === 1 ? "" : "s"}`}>
            ! {errors} {errors === 1 ? "error" : "errors"}
          </span>
        ) : null}
        {warnings > 0 ? (
          <span className="cx-node__tag" aria-label={`${warnings} warning${warnings === 1 ? "" : "s"}`}>
            {warnings} {warnings === 1 ? "warning" : "warnings"}
          </span>
        ) : null}
      </span>
    ) : undefined;

  return (
    <NodeCard
      type={step.type}
      title={step.id}
      subtitle={subtitle}
      status={status}
      executing={executing}
      error={errors > 0}
      selected={selected}
      footer={footer}
      aria-label={`${step.type} step ${step.id}${problems ? `, ${problems} problem${problems === 1 ? "" : "s"}` : ""}`}
      style={{ minHeight: NODE_BASE_HEIGHT + Math.max(0, handles.length - 1) * HANDLE_ROW }}
      onActivate={() => onSelect(String(step.id))}
      inputs={<Handle id="in" type="target" position={Position.Left} className="au-handle au-handle--in cx-handle" />}
      outputs={
        handles.length ? (
          <>
            {handles.map((h, i) => (
              <span key={h.id}>
                <Handle id={h.id} type="source" position={Position.Right} className="au-handle au-handle--out cx-handle" style={{ top: handleOffset(i, handles.length) }} aria-label={`${h.label} output of ${step.id}`} />
                {handles.length > 1 && !linked?.includes(h.id) ? (
                  <span className="cx-handle-label" style={{ top: handleOffset(i, handles.length) }}>
                    {h.label}
                  </span>
                ) : null}
              </span>
            ))}
          </>
        ) : null
      }
    />
  );
}

export const StepNodeMemo = memo(StepNodeView);
