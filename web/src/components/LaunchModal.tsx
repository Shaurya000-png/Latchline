import { useEffect, useState } from "react";
import type { WorkflowPlan, WorkflowPreset } from "../types";

interface LaunchModalProps {
  presets: WorkflowPreset[];
  onClose: () => void;
  onSubmit: (name: string, plan: WorkflowPlan) => Promise<void>;
}

export function LaunchModal({ presets, onClose, onSubmit }: LaunchModalProps) {
  const first = presets[0];
  const [selectedId, setSelectedId] = useState<string>(first?.id ?? "");
  const [name, setName] = useState<string>(first?.name ?? "Custom Workflow");
  const [planJson, setPlanJson] = useState<string>(
    first ? JSON.stringify(first.plan, null, 2) : '{"steps":[]}',
  );
  const [itemCount, setItemCount] = useState<number>(8);
  const [agentGoal, setAgentGoal] = useState<string>(
    "Analyze vendor MSA termination & liability clauses",
  );
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, submitting]);

  const choosePreset = (preset: WorkflowPreset) => {
    setSelectedId(preset.id);
    setName(preset.name);
    const cloned = structuredClone(preset.plan);
    const prepare = cloned.steps.find((s) => s.task === "make_items");
    if (prepare && prepare.input && typeof prepare.input === "object") {
      const cnt = Number((prepare.input as { count?: number }).count ?? 4);
      setItemCount(cnt);
    }
    const agent = cloned.steps.find((s) => s.type === "agent");
    if (agent?.goal) {
      setAgentGoal(agent.goal);
    }
    setPlanJson(JSON.stringify(cloned, null, 2));
    setError(null);
  };

  const updateItemCount = (next: number) => {
    setItemCount(next);
    try {
      const parsed = JSON.parse(planJson) as WorkflowPlan;
      const prepare = parsed.steps?.find((s) => s.task === "make_items");
      if (prepare) {
        prepare.input = { ...(prepare.input as Record<string, unknown> | undefined), count: next };
        setPlanJson(JSON.stringify(parsed, null, 2));
      }
    } catch {
      // ignore if user is mid-edit in raw JSON
    }
  };

  const updateAgentGoal = (nextGoal: string) => {
    setAgentGoal(nextGoal);
    try {
      const parsed = JSON.parse(planJson) as WorkflowPlan;
      const agent = parsed.steps?.find((s) => s.type === "agent");
      if (agent) {
        agent.goal = nextGoal;
        setPlanJson(JSON.stringify(parsed, null, 2));
      }
    } catch {
      // ignore if user is mid-edit in raw JSON
    }
  };

  const handleSubmit = async () => {
    setError(null);
    if (!name.trim()) {
      setError("Run name is required.");
      return;
    }
    let parsed: WorkflowPlan;
    try {
      parsed = JSON.parse(planJson) as WorkflowPlan;
    } catch {
      setError("Invalid JSON in workflow plan. Fix syntax errors before launching.");
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit(name.trim(), parsed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to launch workflow.");
    } finally {
      setSubmitting(false);
    }
  };

  const hasMakeItems =
    selectedId === "fanout-pipeline" || selectedId === "flaky-retry" || selectedId === "approval-gate";
  const hasAgent = selectedId === "durable-agent";

  return (
    <div className="modal-backdrop" onClick={() => !submitting && onClose()}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="launch-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 id="launch-title" style={{ margin: 0, fontSize: 16 }}>Launch Workflow Run</h3>
          <button className="btn btn-sm" onClick={onClose} disabled={submitting} aria-label="Close modal">
            Close
          </button>
        </div>

        <div className="modal-body">
          <div className="preset-grid">
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`preset-card ${selectedId === p.id ? "selected" : ""}`}
                onClick={() => choosePreset(p)}
              >
                <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 4 }}>{p.name}</div>
                <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{p.description}</div>
              </button>
            ))}
          </div>

          <div>
            <label htmlFor="run-name-input" style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 6 }}>
              Run Name
            </label>
            <input
              id="run-name-input"
              className="input"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          {hasMakeItems && (
            <div>
              <label htmlFor="item-count-input" style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 6 }}>
                Generated Items Count (0–100)
              </label>
              <input
                id="item-count-input"
                className="input tabular"
                type="number"
                min={0}
                max={100}
                value={itemCount}
                onChange={(e) => updateItemCount(Number(e.target.value))}
              />
            </div>
          )}

          {hasAgent && (
            <div>
              <label htmlFor="agent-goal-input" style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 6 }}>
                Agent Goal
              </label>
              <input
                id="agent-goal-input"
                className="input"
                value={agentGoal}
                onChange={(e) => updateAgentGoal(e.target.value)}
              />
            </div>
          )}

          <div>
            <label htmlFor="plan-json-input" style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 6 }}>
              Plan Snapshot (JSON)
            </label>
            <textarea
              id="plan-json-input"
              className="mono"
              rows={9}
              value={planJson}
              onChange={(e) => setPlanJson(e.target.value)}
            />
          </div>

          {error && (
            <div className="banner-error" role="alert" style={{ padding: "8px 10px", borderRadius: 6, fontSize: 12.5 }}>
              {error}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={submitting} onClick={() => void handleSubmit()}>
            {submitting ? "Launching..." : "Start Run"}
          </button>
        </div>
      </div>
    </div>
  );
}
