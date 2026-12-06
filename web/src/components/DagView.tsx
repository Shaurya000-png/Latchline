import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatStatus } from "../format";
import type { StepDef, StepExecutionRow, WorkflowPlan } from "../types";

export interface DagViewProps {
  plan: WorkflowPlan;
  currentSteps: StepExecutionRow[];
  allSteps: StepExecutionRow[];
  selectedStepId?: string | null;
  onSelectStep?: (stepId: string) => void;
  onApprove?: (stepId: string, approved: boolean) => void;
  onRetry?: (stepId: string) => void;
}

interface DagEdge {
  id: string;
  fromId: string;
  toId: string;
  d: string;
  statusClass: string;
}

const PARENT_TYPES = new Set(["task", "for_each", "approval", "agent"]);

function computeDagLevels(plan: WorkflowPlan): StepDef[][] {
  const stepMap = new Map<string, StepDef>();
  for (const step of plan.steps) {
    stepMap.set(step.id, step);
  }

  const levelCache = new Map<string, number>();
  const visiting = new Set<string>();

  const getLevel = (id: string): number => {
    const cached = levelCache.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;

    visiting.add(id);
    const step = stepMap.get(id);
    const deps = step?.depends_on ?? [];
    let maxParentLevel = -1;
    for (const depId of deps) {
      if (stepMap.has(depId)) {
        maxParentLevel = Math.max(maxParentLevel, getLevel(depId));
      }
    }
    visiting.delete(id);

    const level = maxParentLevel + 1;
    levelCache.set(id, level);
    return level;
  };

  const levels: StepDef[][] = [];
  for (const step of plan.steps) {
    const lvl = getLevel(step.id);
    let bucket = levels[lvl];
    if (!bucket) {
      bucket = [];
      levels[lvl] = bucket;
    }
    bucket.push(step);
  }
  return levels.filter((lvl) => lvl.length > 0);
}

export function DagView({
  plan,
  currentSteps,
  allSteps,
  selectedStepId = null,
  onSelectStep,
  onApprove,
  onRetry,
}: DagViewProps) {
  const levels = useMemo(() => computeDagLevels(plan), [plan]);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [edges, setEdges] = useState<DagEdge[]>([]);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const latestParentByStep = useMemo(() => {
    const map = new Map<string, StepExecutionRow>();
    for (const step of allSteps) {
      if (PARENT_TYPES.has(step.step_type)) {
        map.set(step.step_id, step);
      }
    }
    for (const step of currentSteps) {
      if (PARENT_TYPES.has(step.step_type)) {
        map.set(step.step_id, step);
      }
    }
    return map;
  }, [allSteps, currentSteps]);

  const fanoutStats = useMemo(() => {
    const map = new Map<string, { total: number; completed: number; failed: number }>();
    for (const row of currentSteps) {
      if (row.step_type === "for_each_iteration") {
        const entry = map.get(row.step_id) ?? { total: 0, completed: 0, failed: 0 };
        entry.total += 1;
        if (row.status === "succeeded") entry.completed += 1;
        if (row.status === "failed" || row.status === "dead_letter") entry.failed += 1;
        map.set(row.step_id, entry);
      }
    }
    return map;
  }, [currentSteps]);

  const setNodeRef = useCallback(
    (stepId: string) => (el: HTMLDivElement | null) => {
      if (el) {
        nodeRefs.current.set(stepId, el);
      } else {
        nodeRefs.current.delete(stepId);
      }
    },
    [],
  );

  const recomputeEdges = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const canvasRect = canvas.getBoundingClientRect();
    const width = canvas.scrollWidth;
    const height = canvas.scrollHeight;

    const nextEdges: DagEdge[] = [];
    for (const step of plan.steps) {
      const deps = step.depends_on ?? [];
      if (deps.length === 0) continue;
      const toEl = nodeRefs.current.get(step.id);
      if (!toEl) continue;
      const toRect = toEl.getBoundingClientRect();

      for (const depId of deps) {
        const fromEl = nodeRefs.current.get(depId);
        if (!fromEl) continue;
        const fromRect = fromEl.getBoundingClientRect();

        const fromRight = fromRect.right - canvasRect.left + canvas.scrollLeft;
        const fromCenterY = fromRect.top - canvasRect.top + fromRect.height / 2 + canvas.scrollTop;
        const toLeft = toRect.left - canvasRect.left + canvas.scrollLeft;
        const toCenterY = toRect.top - canvasRect.top + toRect.height / 2 + canvas.scrollTop;

        let d: string;
        if (toLeft >= fromRight + 8) {
          const dx = Math.max(24, (toLeft - fromRight) * 0.5);
          d = `M ${fromRight} ${fromCenterY} C ${fromRight + dx} ${fromCenterY}, ${toLeft - dx} ${toCenterY}, ${toLeft} ${toCenterY}`;
        } else {
          const fromCenterX = fromRect.left - canvasRect.left + fromRect.width / 2 + canvas.scrollLeft;
          const fromBottom = fromRect.bottom - canvasRect.top + canvas.scrollTop;
          const toCenterX = toRect.left - canvasRect.left + toRect.width / 2 + canvas.scrollLeft;
          const toTop = toRect.top - canvasRect.top + canvas.scrollTop;
          const dy = Math.max(20, Math.abs(toTop - fromBottom) * 0.5);
          d = `M ${fromCenterX} ${fromBottom} C ${fromCenterX} ${fromBottom + dy}, ${toCenterX} ${toTop - dy}, ${toCenterX} ${toTop}`;
        }

        const fromExec = latestParentByStep.get(depId);
        const toExec = latestParentByStep.get(step.id);
        let statusClass = "dag-edge-pending";
        if (toExec?.status === "failed" || toExec?.status === "dead_letter" || fromExec?.status === "failed" || fromExec?.status === "dead_letter") {
          statusClass = "dag-edge-failed";
        } else if (fromExec?.status === "succeeded") {
          statusClass = "dag-edge-completed";
        } else if (fromExec?.status === "running" || toExec?.status === "running") {
          statusClass = "dag-edge-running";
        }

        nextEdges.push({
          id: `${depId}->${step.id}`,
          fromId: depId,
          toId: step.id,
          d,
          statusClass,
        });
      }
    }

    setCanvasSize({ width, height });
    setEdges(nextEdges);
  }, [latestParentByStep, plan.steps]);

  useLayoutEffect(() => {
    recomputeEdges();
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      recomputeEdges();
    });
    observer.observe(canvas);
    for (const el of nodeRefs.current.values()) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [levels, recomputeEdges]);

  return (
    <div className="dag-canvas" ref={canvasRef}>
      {edges.length > 0 && canvasSize.width > 0 && canvasSize.height > 0 && (
        <svg
          className="dag-edges"
          width={canvasSize.width}
          height={canvasSize.height}
          viewBox={`0 0 ${canvasSize.width} ${canvasSize.height}`}
          aria-hidden="true"
        >
          {edges.map((edge) => (
            <path
              key={edge.id}
              d={edge.d}
              className={`dag-edge ${edge.statusClass} ${
                selectedStepId && (edge.fromId === selectedStepId || edge.toId === selectedStepId)
                  ? "dag-edge-highlight"
                  : ""
              }`}
              fill="none"
            />
          ))}
        </svg>
      )}

      <div className="dag-levels">
        {levels.map((levelSteps, lvlIdx) => (
          <div key={lvlIdx} className="dag-level">
            {levelSteps.map((step) => {
              const exec = latestParentByStep.get(step.id);
              const status = exec?.status ?? "pending";
              const fanout = fanoutStats.get(step.id);
              const isSelected = selectedStepId === step.id;
              const fanoutPct =
                fanout && fanout.total > 0
                  ? Math.round(((fanout.completed + fanout.failed) / fanout.total) * 100)
                  : 0;

              return (
                <div
                  key={step.id}
                  ref={setNodeRef(step.id)}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  aria-label={`Inspect step ${step.id}, status ${formatStatus(status)}`}
                  className={`dag-node dag-node-${status} ${isSelected ? "dag-node-selected" : ""}`}
                  onClick={() => onSelectStep?.(step.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectStep?.(step.id);
                    }
                  }}
                >
                  <div className="dag-node-header">
                    <span className="dag-node-id">{step.id}</span>
                    <span className="pill">{step.type}</span>
                  </div>

                  <div className="dag-node-meta">
                    <span className={`badge badge-${status}`}>{formatStatus(status)}</span>
                    {exec && exec.attempt_number > 1 && (
                      <span className="dag-node-attempt">#{exec.attempt_number}</span>
                    )}
                  </div>

                  {fanout && fanout.total > 0 && (
                    <div className="dag-fanout">
                      <div className="dag-fanout-text">
                        <span>
                          {fanout.completed}/{fanout.total} items
                        </span>
                        {fanout.failed > 0 && (
                          <span className="dag-fanout-failed">{fanout.failed} failed</span>
                        )}
                      </div>
                      <div className="dag-fanout-track">
                        <div
                          className="dag-fanout-fill"
                          style={{ width: `${fanoutPct}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {status === "awaiting_approval" && onApprove && (
                    <div className="dag-node-actions">
                      <button
                        type="button"
                        className="btn-primary btn-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          onApprove(step.id, true);
                        }}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="btn-danger btn-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          onApprove(step.id, false);
                        }}
                      >
                        Reject
                      </button>
                    </div>
                  )}

                  {status === "failed" && onRetry && (
                    <div className="dag-node-actions">
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRetry(step.id);
                        }}
                      >
                        Retry from here
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
