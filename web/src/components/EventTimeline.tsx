import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { formatRelativeTime } from "../format";
import { buildTimelineGroups, type TimelineGroup } from "../timeline";
import type { StepExecutionEventRow } from "../types";

export interface EventTimelineProps {
  events: StepExecutionEventRow[];
  onInspectStep?: (stepId: string) => void;
}

function formatEventLabel(event: StepExecutionEventRow): string {
  switch (event.event_type) {
    case "step_created":
    case "created":
      return "Step queued";
    case "step_claimed":
    case "claimed":
      return event.claimed_by ? `Claimed by ${event.claimed_by}` : "Claimed by worker";
    case "step_started":
    case "started":
      return "Execution started";
    case "step_completed":
    case "completed":
      return "Completed successfully";
    case "step_failed":
    case "failed":
      return "Execution failed";
    case "step_retrying":
    case "retrying":
      return "Scheduled for retry";
    case "lease_expired":
      return "Worker lease expired";
    case "waiting_approval":
    case "approval_requested":
      return "Paused for human approval";
    case "approved":
      return "Approved by operator";
    case "rejected":
      return "Rejected by operator";
    case "cancelled":
      return "Cancelled";
    default:
      return event.event_type.replace(/_/g, " ");
  }
}

function getEventTone(eventType: string): string {
  if (eventType.includes("fail") || eventType.includes("reject") || eventType.includes("expired")) {
    return "failed";
  }
  if (eventType.includes("complete") || eventType.includes("approv")) {
    return "completed";
  }
  if (eventType.includes("wait")) {
    return "waiting_approval";
  }
  if (eventType.includes("claim") || eventType.includes("start")) {
    return "running";
  }
  return "pending";
}

export function EventTimeline({ events, onInspectStep }: EventTimelineProps) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const groups = useMemo<TimelineGroup[]>(() => buildTimelineGroups(events), [events]);

  const togglePayload = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  if (events.length === 0) {
    return (
      <div className="empty-inline">
        No execution events recorded yet. Events appear as workers claim and complete steps.
      </div>
    );
  }

  return (
    <div className="timeline-groups">
      {groups.map((group) => {
        const firstEvent = group.events[0];
        const lastEvent = group.events[group.events.length - 1];
        return (
          <section key={group.key} className="timeline-group">
            <header className="timeline-group-header">
              <div className="timeline-group-title">
                {group.stepId ? (
                  onInspectStep ? (
                    <button
                      type="button"
                      className="timeline-step-link"
                      onClick={() => onInspectStep(group.stepId!)}
                    >
                      {group.stepId}
                    </button>
                  ) : (
                    <span className="mono">{group.stepId}</span>
                  )
                ) : (
                  <span className="mono">Workflow event</span>
                )}
                {group.attemptNumber !== null && (
                  <span className="pill">Attempt #{group.attemptNumber}</span>
                )}
                {group.iterationIndex !== null && (
                  <span className="pill">Item {group.iterationIndex}</span>
                )}
              </div>
              <div className="timeline-group-meta muted">
                <span>{group.events.length} events</span>
                {firstEvent && lastEvent && (
                  <span title={`${firstEvent.created_at} -> ${lastEvent.created_at}`}>
                    {formatRelativeTime(lastEvent.created_at)}
                  </span>
                )}
              </div>
            </header>

            <ol className="timeline-list">
              {group.events.map((event) => {
                const isExpanded = expandedIds.has(event.id);
                const tone = getEventTone(event.event_type);
                return (
                  <li key={event.id} className="timeline-item">
                    <span className={`timeline-dot timeline-dot-${tone}`} aria-hidden="true" />
                    <div className="timeline-item-content">
                      <div className="timeline-item-row">
                        <div className="timeline-item-main">
                          <span className="timeline-item-summary">{formatEventLabel(event)}</span>
                          <code className="timeline-item-type">{event.event_type}</code>
                        </div>
                        <div className="timeline-item-actions">
                          <span className="timeline-item-time" title={event.created_at}>
                            {new Date(event.created_at).toLocaleTimeString([], {
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                            })}
                          </span>
                          <button
                            type="button"
                            className="btn-ghost-xs"
                            aria-expanded={isExpanded}
                            onClick={() => togglePayload(event.id)}
                          >
                            {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            Payload
                          </button>
                        </div>
                      </div>
                      {isExpanded && (
                        <pre className="json-block timeline-payload">
                          {JSON.stringify(event, null, 2)}
                        </pre>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>
        );
      })}
    </div>
  );
}
