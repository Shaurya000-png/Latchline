import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronUp, Copy } from "lucide-react";
import { formatDurationMs, formatRelativeTime, formatStatus } from "../format";
import type { RunDetail as RunDetailType, StepExecutionRow } from "../types";
import { DagView } from "./DagView";
import { EventTimeline } from "./EventTimeline";
import { StepInspectorDrawer } from "./StepInspectorDrawer";

type DetailTab = "steps" | "events" | "traces" | "effects" | "plan";

interface RunDetailProps {
  detail: RunDetailType;
  onApprove: (stepId: string, approved: boolean) => void;
  onRetry: (stepId: string) => void;
  onCancel: () => void;
}

function summarizePayload(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return `[${value.length} items]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    return entries
      .slice(0, 3)
      .map(([k, v]) => `${k}: ${typeof v === "object" ? "{…}" : String(v)}`)
      .join(", ");
  }
  return String(value);
}

function summarizeAttemptRow(step: StepExecutionRow): { text: string; isError: boolean } {
  if (step.error !== null && step.error !== undefined) {
    return { text: summarizePayload(step.error) || "Error recorded", isError: true };
  }
  if (step.output !== null && step.output !== undefined) {
    return { text: summarizePayload(step.output) || "Completed", isError: false };
  }
  if (step.status === "awaiting_approval") {
    return { text: "Awaiting operator decision", isError: false };
  }
  if (step.status === "running") {
    return { text: step.claimed_by ? `Running on ${step.claimed_by}` : "Running", isError: false };
  }
  return { text: "—", isError: false };
}

export function RunDetail({ detail, onApprove, onRetry, onCancel }: RunDetailProps) {
  const { run, currentSteps, allSteps, events, traces, sideEffects } = detail;

  const [tab, setTab] = useState<DetailTab>("steps");
  const [inspectedStepId, setInspectedStepId] = useState<string | null>(null);
  const [inspectedAttemptId, setInspectedAttemptId] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [copiedPlan, setCopiedPlan] = useState(false);

  const canCancel =
    run.status === "running" || run.status === "continuing" || run.status === "awaiting_approval";

  const waitingApprovalStep = useMemo(
    () => currentSteps.find((s) => s.status === "awaiting_approval") ?? null,
    [currentSteps],
  );

  const retryableStepId = useMemo(() => {
    if (run.status !== "failed") return null;
    if (run.error_step_id) return run.error_step_id;
    const failed = [...allSteps].reverse().find((s) => s.status === "failed");
    return failed?.step_id ?? null;
  }, [allSteps, run.error_step_id, run.status]);

  const openInspector = (stepId: string, attemptId: string | null = null) => {
    setInspectedStepId(stepId);
    setInspectedAttemptId(attemptId);
  };

  const closeInspector = () => {
    setInspectedStepId(null);
    setInspectedAttemptId(null);
  };

  const inspectedStepDef = useMemo(
    () => (inspectedStepId ? (run.plan.steps.find((s) => s.id === inspectedStepId) ?? null) : null),
    [inspectedStepId, run.plan.steps],
  );

  const inspectedAttempts = useMemo(
    () => (inspectedStepId ? allSteps.filter((s) => s.step_id === inspectedStepId) : []),
    [allSteps, inspectedStepId],
  );

  const handleCopyText = async (text: string, which: "id" | "plan") => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === "id") {
        setCopiedId(true);
        window.setTimeout(() => setCopiedId(false), 1500);
      } else {
        setCopiedPlan(true);
        window.setTimeout(() => setCopiedPlan(false), 1500);
      }
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  return (
    <div className="run-detail">
      <div className="card run-header-card">
        <div className="detail-header">
          <div className="run-header-main">
            <div className="run-header-title-row">
              <h2 className="run-header-title">{run.name}</h2>
              <span className={`badge badge-${run.status}`}>{formatStatus(run.status)}</span>
            </div>

            <div className="run-header-meta">
              <button
                type="button"
                className="copy-id-btn"
                onClick={() => handleCopyText(run.id, "id")}
                title={`Copy full run ID: ${run.id}`}
              >
                <span className="mono">{run.id.slice(0, 8)}</span>
                {copiedId ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedId ? "Copied" : "Copy ID"}</span>
              </button>
              <span className="meta-sep" aria-hidden="true">
                ·
              </span>
              <span title={run.created_at}>Started {formatRelativeTime(run.created_at)}</span>
              <span className="meta-sep" aria-hidden="true">
                ·
              </span>
              <span>Duration {formatDurationMs(run.created_at, run.completed_at)}</span>
              <button
                type="button"
                className="btn-ghost-xs"
                aria-expanded={showDetails}
                onClick={() => setShowDetails((prev) => !prev)}
              >
                {showDetails ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                Details
              </button>
            </div>
          </div>

          <div className="actions-row">
            {waitingApprovalStep && (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onApprove(waitingApprovalStep.step_id, true)}
                >
                  Approve
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => onApprove(waitingApprovalStep.step_id, false)}
                >
                  Reject
                </button>
              </>
            )}
            {retryableStepId && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onRetry(retryableStepId)}
              >
                Retry {retryableStepId}
              </button>
            )}
            {canCancel && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => onCancel()}
              >
                Cancel Run
              </button>
            )}
          </div>
        </div>

        {showDetails && (
          <dl className="meta-drawer">
            <div>
              <dt>Run UUID</dt>
              <dd className="mono">{run.id}</dd>
            </div>
            {run.owner_id && (
              <div>
                <dt>Owner ID</dt>
                <dd className="mono">{run.owner_id}</dd>
              </div>
            )}
            <div>
              <dt>Created (ISO)</dt>
              <dd className="mono">{run.created_at}</dd>
            </div>
            <div>
              <dt>Updated (ISO)</dt>
              <dd className="mono">{run.updated_at}</dd>
            </div>
            <div>
              <dt>Completed (ISO)</dt>
              <dd className="mono">{run.completed_at ?? "—"}</dd>
            </div>
          </dl>
        )}

        {run.status === "failed" && run.error_message && (
          <div className="run-callout run-callout-error" role="alert">
            <div className="run-callout-body">
              <strong>
                Failure{run.error_step_id ? ` in ${run.error_step_id}` : ""}:
              </strong>{" "}
              <span>{run.error_message}</span>
            </div>
            {run.error_step_id && (
              <button
                type="button"
                className="btn-ghost-xs"
                onClick={() => openInspector(run.error_step_id!, null)}
              >
                Inspect step
              </button>
            )}
          </div>
        )}

        {waitingApprovalStep && (
          <div className="run-callout run-callout-approval">
            <div className="run-callout-body">
              <strong>Awaiting approval:</strong> Step{" "}
              <code>{waitingApprovalStep.step_id}</code> is paused for operator review.
            </div>
            <button
              type="button"
              className="btn-ghost-xs"
              onClick={() => openInspector(waitingApprovalStep.step_id, waitingApprovalStep.id)}
            >
              Inspect step
            </button>
          </div>
        )}
      </div>

      <div className="card">
        <div className="section-header-row">
          <h3 style={{ margin: 0 }}>Execution Graph</h3>
          <span className="muted" style={{ fontSize: 12 }}>
            Click any step to inspect inputs, outputs &amp; attempts
          </span>
        </div>
        <DagView
          plan={run.plan}
          currentSteps={currentSteps}
          allSteps={allSteps}
          selectedStepId={inspectedStepId}
          onSelectStep={(stepId) => openInspector(stepId, null)}
          onApprove={(stepId, approved) => onApprove(stepId, approved)}
          onRetry={(stepId) => onRetry(stepId)}
        />
      </div>

      <div className="card">
        <div className="detail-tabs" role="tablist" aria-label="Execution details">
          {(
            [
              ["steps", `Execution Attempts (${allSteps.length})`],
              ["events", `Event Timeline (${events.length})`],
              ["traces", `Agent Flight Recorder (${traces.length})`],
              ["effects", `Side Effects (${sideEffects.length})`],
              ["plan", "Plan Snapshot"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              id={`detail-tab-${key}`}
              type="button"
              role="tab"
              aria-selected={tab === key}
              aria-controls={`detail-panel-${key}`}
              className={`detail-tab ${tab === key ? "active" : ""}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div
          id={`detail-panel-${tab}`}
          role="tabpanel"
          aria-labelledby={`detail-tab-${tab}`}
        >

        {tab === "steps" && (
          <div className="table-wrap">
            {allSteps.length === 0 ? (
              <div className="empty-inline">No step executions recorded yet.</div>
            ) : (
              <table className="attempts-table">
                <thead>
                  <tr>
                    <th>Step</th>
                    <th>Attempt</th>
                    <th>Status</th>
                    <th>Worker</th>
                    <th>Duration</th>
                    <th>Summary</th>
                  </tr>
                </thead>
                <tbody>
                  {allSteps.map((step) => {
                    const summary = summarizeAttemptRow(step);
                    const isSelected = inspectedAttemptId === step.id;
                    return (
                      <tr
                        key={step.id}
                        tabIndex={0}
                        className={`attempt-row ${isSelected ? "selected" : ""}`}
                        onClick={() => openInspector(step.step_id, step.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openInspector(step.step_id, step.id);
                          }
                        }}
                      >
                        <td className="mono">
                          {step.step_id}
                          {typeof step.iteration_index === "number" &&
                            step.iteration_index >= 0 && (
                              <span className="muted"> [{step.iteration_index}]</span>
                            )}
                        </td>
                        <td className="mono">
                          #{step.attempt_number}
                          {step.retries > 0 && (
                            <span className="muted"> ({step.retries}r)</span>
                          )}
                        </td>
                        <td>
                          <span className={`badge badge-${step.status}`}>
                            {formatStatus(step.status)}
                          </span>
                        </td>
                        <td className="mono">{step.claimed_by || "—"}</td>
                        <td className="mono">
                          {formatDurationMs(step.created_at, step.updated_at)}
                        </td>
                        <td className="attempt-summary-cell">
                          <span
                            className={`attempt-summary-text ${
                              summary.isError ? "is-error" : ""
                            }`}
                          >
                            {summary.text}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

        {tab === "events" && (
          <EventTimeline
            events={events}
            onInspectStep={(stepId) => openInspector(stepId, null)}
          />
        )}

        {tab === "traces" && (
          <div className="trace-list">
            {traces.length === 0 ? (
              <div className="empty-inline">No agent traces recorded for this workflow.</div>
            ) : (
              traces.map((trace) => (
                <div key={trace.id} className="trace-card">
                  <div className="trace-header">
                    <div className="row gap-sm">
                      <span className="mono">{trace.step_id}</span>
                      <span className="pill">Attempt #{trace.attempt_number}</span>
                      <span className="pill">Iter {trace.iteration}</span>
                      <span className="pill">{trace.block_type}</span>
                    </div>
                    <span className="muted" style={{ fontSize: 12 }} title={trace.created_at}>
                      {formatRelativeTime(trace.created_at)}
                    </span>
                  </div>
                  <pre className="json-block">
                    {typeof trace.content === "string"
                      ? trace.content
                      : JSON.stringify(trace.content, null, 2)}
                  </pre>
                </div>
              ))
            )}
          </div>
        )}

        {tab === "effects" && (
          <div className="table-wrap">
            {sideEffects.length === 0 ? (
              <div className="empty-inline">No idempotent side effects recorded.</div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Step</th>
                    <th>Idempotency Key</th>
                    <th>Recorded</th>
                    <th>Payload</th>
                  </tr>
                </thead>
                <tbody>
                  {sideEffects.map((effect) => (
                    <tr key={effect.id}>
                      <td className="mono">
                        {effect.step_id}
                        {typeof effect.iteration_index === "number" &&
                          effect.iteration_index >= 0 && (
                            <span className="muted"> [{effect.iteration_index}]</span>
                          )}
                      </td>
                      <td className="mono">{effect.idempotency_key}</td>
                      <td title={effect.created_at}>{formatRelativeTime(effect.created_at)}</td>
                      <td className="attempt-summary-cell">
                        <span className="attempt-summary-text mono">
                          {summarizePayload(effect.payload) || "null"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {tab === "plan" && (
          <div className="plan-snapshot">
            <div className="inspector-json-toolbar">
              <span className="inspector-json-kind">
                {run.plan.steps.length} step{run.plan.steps.length === 1 ? "" : "s"}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleCopyText(JSON.stringify(run.plan, null, 2), "plan")}
              >
                {copiedPlan ? (
                  <>
                    <Check size={14} /> Copied
                  </>
                ) : (
                  <>
                    <Copy size={14} /> Copy JSON
                  </>
                )}
              </button>
            </div>
            <pre className="json-block">{JSON.stringify(run.plan, null, 2)}</pre>
          </div>
        )}
        </div>
      </div>

      <StepInspectorDrawer
        open={inspectedStepId !== null}
        stepId={inspectedStepId}
        stepDef={inspectedStepDef}
        attempts={inspectedAttempts}
        initialAttemptId={inspectedAttemptId}
        onClose={closeInspector}
        onApprove={(stepId) => onApprove(stepId, true)}
        onReject={(stepId) => onApprove(stepId, false)}
        onRetry={(stepId) => onRetry(stepId)}
      />
    </div>
  );
}
