import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { formatDurationMs, formatRelativeTime, formatStatus } from "../format";
import type { StepDef, StepExecutionRow } from "../types";

export interface StepInspectorDrawerProps {
  open: boolean;
  stepId: string | null;
  stepDef: StepDef | null;
  attempts: StepExecutionRow[];
  initialAttemptId: string | null;
  onClose: () => void;
  onApprove?: (stepId: string) => void;
  onReject?: (stepId: string) => void;
  onRetry?: (stepId: string) => void;
}

type InspectorTab = "overview" | "input" | "output" | "error" | "metadata";

function describeJsonValue(value: unknown): {
  kindLabel: string;
  isEmpty: boolean;
  formatted: string;
} {
  if (value === null) {
    return { kindLabel: "null (no value recorded)", isEmpty: true, formatted: "null" };
  }
  if (value === undefined) {
    return { kindLabel: "undefined", isEmpty: true, formatted: "undefined" };
  }
  if (Array.isArray(value)) {
    return {
      kindLabel: value.length === 0 ? "[] (empty array)" : `Array (${value.length} items)`,
      isEmpty: value.length === 0,
      formatted: JSON.stringify(value, null, 2),
    };
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    return {
      kindLabel: keys.length === 0 ? "{} (empty object)" : `Object (${keys.length} keys)`,
      isEmpty: keys.length === 0,
      formatted: JSON.stringify(value, null, 2),
    };
  }
  return {
    kindLabel: typeof value,
    isEmpty: false,
    formatted: typeof value === "string" ? value : JSON.stringify(value, null, 2),
  };
}

function summarizeAttempt(attempt: StepExecutionRow): string {
  const iter =
    typeof attempt.iteration_index === "number" && attempt.iteration_index >= 0
      ? `item ${attempt.iteration_index} · `
      : "";
  return `${iter}#${attempt.attempt_number} · ${formatStatus(attempt.status)}`;
}

export function StepInspectorDrawer({
  open,
  stepId,
  stepDef,
  attempts,
  initialAttemptId,
  onClose,
  onApprove,
  onReject,
  onRetry,
}: StepInspectorDrawerProps) {
  const [activeTab, setActiveTab] = useState<InspectorTab>("overview");
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | null>(initialAttemptId);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    if (initialAttemptId && attempts.some((a) => a.id === initialAttemptId)) {
      setSelectedAttemptId(initialAttemptId);
    } else if (attempts.length > 0) {
      setSelectedAttemptId(attempts[attempts.length - 1]?.id ?? null);
    } else {
      setSelectedAttemptId(null);
    }
    setActiveTab("overview");
  }, [open, stepId, initialAttemptId, attempts]);

  useEffect(() => {
    if (!open) return;
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
        return;
      }
      if (event.key === "Tab" && drawerRef.current) {
        const focusables = drawerRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
      previouslyFocusedRef.current?.focus();
      previouslyFocusedRef.current = null;
    };
  }, [open, onClose]);

  const selectedAttempt = useMemo(() => {
    if (attempts.length === 0) return null;
    return attempts.find((a) => a.id === selectedAttemptId) ?? attempts[attempts.length - 1] ?? null;
  }, [attempts, selectedAttemptId]);

  if (!open || !stepId) {
    return null;
  }

  const handleCopy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(label);
      window.setTimeout(() => setCopiedKey((prev) => (prev === label ? null : prev)), 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const payloadByTab: Record<Exclude<InspectorTab, "overview">, unknown> = {
    input: selectedAttempt ? selectedAttempt.input : (stepDef?.input ?? null),
    output: selectedAttempt ? selectedAttempt.output : null,
    error: selectedAttempt ? selectedAttempt.error : null,
    metadata: selectedAttempt ? selectedAttempt.metadata : {},
  };

  const statusText = selectedAttempt ? selectedAttempt.status : "pending";
  const stepType = selectedAttempt?.step_type ?? stepDef?.type ?? "task";

  return (
    <div
      className="inspector-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <aside
        ref={drawerRef}
        className="inspector-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="inspector-drawer-title"
      >
        <div className="inspector-header">
          <div className="inspector-title-group">
            <div className="inspector-kicker">Step Inspector</div>
            <div className="inspector-title-row">
              <h3 id="inspector-drawer-title" className="inspector-title">
                {stepId}
              </h3>
              <span className="pill">{stepType}</span>
              <span className={`badge badge-${statusText}`}>{formatStatus(statusText)}</span>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="btn-icon"
            onClick={onClose}
            aria-label="Close step inspector"
          >
            <X size={18} />
          </button>
        </div>

        {attempts.length > 1 && (
          <div className="inspector-attempt-bar">
            <label htmlFor="inspector-attempt-select" className="inspector-attempt-label">
              Execution ({attempts.length})
            </label>
            <select
              id="inspector-attempt-select"
              className="inspector-attempt-select"
              value={selectedAttempt?.id ?? ""}
              onChange={(e) => setSelectedAttemptId(e.target.value)}
            >
              {attempts.map((attempt) => (
                <option key={attempt.id} value={attempt.id}>
                  {summarizeAttempt(attempt)}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="inspector-tabs" role="tablist" aria-label="Step inspection sections">
          {(["overview", "input", "output", "error", "metadata"] as const).map((tab) => {
            const hasErrorDot =
              tab === "error" && selectedAttempt?.error !== null && selectedAttempt?.error !== undefined;
            return (
              <button
                key={tab}
                id={`inspector-tab-${tab}`}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                aria-controls={`inspector-panel-${tab}`}
                className={`inspector-tab ${activeTab === tab ? "active" : ""}`}
                onClick={() => setActiveTab(tab)}
              >
                {tab.charAt(0).toUpperCase() + tab.slice(1)}
                {hasErrorDot && <span className="inspector-dot-error" aria-hidden="true" />}
              </button>
            );
          })}
        </div>

        <div
          id={`inspector-panel-${activeTab}`}
          role="tabpanel"
          aria-labelledby={`inspector-tab-${activeTab}`}
          className="inspector-body"
        >
          {activeTab === "overview" ? (
            <div className="inspector-overview">
              {selectedAttempt ? (
                <>
                  {selectedAttempt.error !== null && selectedAttempt.error !== undefined && (
                    <div className="inspector-alert inspector-alert-error">
                      <div className="inspector-alert-title">Step Error</div>
                      <pre className="inspector-alert-text">
                        {typeof selectedAttempt.error === "string"
                          ? selectedAttempt.error
                          : JSON.stringify(selectedAttempt.error, null, 2)}
                      </pre>
                    </div>
                  )}

                  {selectedAttempt.status === "awaiting_approval" && (onApprove || onReject) && (
                    <div className="inspector-alert inspector-alert-approval">
                      <div className="inspector-alert-title">Human approval required</div>
                      <p className="muted" style={{ margin: "4px 0 10px" }}>
                        Approve to resume downstream steps or reject to fail the workflow.
                      </p>
                      <div className="row gap-sm">
                        {onApprove && (
                          <button
                            type="button"
                            className="btn-primary btn-sm"
                            onClick={() => onApprove(stepId)}
                          >
                            Approve
                          </button>
                        )}
                        {onReject && (
                          <button
                            type="button"
                            className="btn-danger btn-sm"
                            onClick={() => onReject(stepId)}
                          >
                            Reject
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {selectedAttempt.status === "failed" && onRetry && (
                    <div className="inspector-alert">
                      <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                        <span>Retry workflow from this failed step</span>
                        <button
                          type="button"
                          className="btn-secondary btn-sm"
                          onClick={() => onRetry(stepId)}
                        >
                          Retry from here
                        </button>
                      </div>
                    </div>
                  )}

                  <dl className="inspector-kv-grid">
                    <div>
                      <dt>Attempt</dt>
                      <dd className="mono">#{selectedAttempt.attempt_number}</dd>
                    </div>
                    <div>
                      <dt>Retries</dt>
                      <dd className="mono">{selectedAttempt.retries}</dd>
                    </div>
                    <div>
                      <dt>Duration</dt>
                      <dd className="mono">
                        {formatDurationMs(selectedAttempt.created_at, selectedAttempt.updated_at)}
                      </dd>
                    </div>
                    <div>
                      <dt>Worker</dt>
                      <dd className="mono">{selectedAttempt.claimed_by || "Unassigned"}</dd>
                    </div>
                    <div>
                      <dt>Created</dt>
                      <dd title={selectedAttempt.created_at}>
                        {formatRelativeTime(selectedAttempt.created_at)}
                      </dd>
                    </div>
                    <div>
                      <dt>Updated</dt>
                      <dd title={selectedAttempt.updated_at}>
                        {formatRelativeTime(selectedAttempt.updated_at)}
                      </dd>
                    </div>
                    {typeof selectedAttempt.iteration_index === "number" &&
                      selectedAttempt.iteration_index >= 0 && (
                        <div>
                          <dt>Iteration Index</dt>
                          <dd className="mono">{selectedAttempt.iteration_index}</dd>
                        </div>
                      )}
                    {selectedAttempt.lease_expires_at && (
                      <div>
                        <dt>Lease Expires</dt>
                        <dd title={selectedAttempt.lease_expires_at}>
                          {formatRelativeTime(selectedAttempt.lease_expires_at)}
                        </dd>
                      </div>
                    )}
                  </dl>
                </>
              ) : (
                <div className="inspector-empty-state">
                  No execution attempt recorded yet for <code>{stepId}</code>.
                </div>
              )}

              {stepDef && (
                <div className="inspector-def-card">
                  <div className="inspector-def-title">Plan Definition</div>
                  <dl className="inspector-kv-grid">
                    <div>
                      <dt>Type</dt>
                      <dd className="mono">{stepDef.type}</dd>
                    </div>
                    <div>
                      <dt>Task / Goal</dt>
                      <dd className="mono">{stepDef.task ?? stepDef.item_task ?? stepDef.goal ?? "—"}</dd>
                    </div>
                    <div>
                      <dt>Depends On</dt>
                      <dd className="mono">
                        {stepDef.depends_on && stepDef.depends_on.length > 0
                          ? stepDef.depends_on.join(", ")
                          : "None (root step)"}
                      </dd>
                    </div>
                    {stepDef.on_failure && (
                      <div>
                        <dt>On Failure</dt>
                        <dd className="mono">{stepDef.on_failure}</dd>
                      </div>
                    )}
                  </dl>
                </div>
              )}
            </div>
          ) : (
            (() => {
              const rawValue = payloadByTab[activeTab];
              const info = describeJsonValue(rawValue);
              return (
                <div className="inspector-json-view">
                  <div className="inspector-json-toolbar">
                    <span className={`inspector-json-kind ${info.isEmpty ? "is-empty" : ""}`}>
                      {info.kindLabel}
                    </span>
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      onClick={() => handleCopy(activeTab, info.formatted)}
                    >
                      {copiedKey === activeTab ? (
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
                  <pre className="json-block">{info.formatted}</pre>
                </div>
              );
            })()
          )}
        </div>
      </aside>
    </div>
  );
}
