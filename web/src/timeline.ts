import type { StepExecutionEventRow } from "./types.js";

export interface TimelineGroup {
  key: string;
  groupIdentity: string;
  stepId: string | null;
  attemptNumber: number | null;
  iterationIndex: number | null;
  events: StepExecutionEventRow[];
}

function getEventGroupIdentity(event: StepExecutionEventRow): {
  groupIdentity: string;
  stepId: string | null;
  attemptNumber: number | null;
  iterationIndex: number | null;
} {
  const stepId =
    typeof event.step_id === "string" && event.step_id.trim().length > 0
      ? event.step_id
      : null;
  const attemptNumber =
    typeof event.attempt_number === "number" && Number.isFinite(event.attempt_number)
      ? event.attempt_number
      : null;
  const iterationIndex =
    typeof event.iteration_index === "number" && event.iteration_index >= 0
      ? event.iteration_index
      : null;

  const groupIdentity = `${stepId ?? "__unscoped__"}::${attemptNumber ?? "__none__"}::${
    iterationIndex ?? ""
  }`;

  return { groupIdentity, stepId, attemptNumber, iterationIndex };
}

/**
 * Preserves the authoritative event sequence returned by the API (ordered by
 * PostgreSQL identity `id ASC`) and groups only contiguous events sharing the
 * same step, attempt, and iteration. Never reorders events by `created_at`.
 */
export function buildTimelineGroups(events: StepExecutionEventRow[]): TimelineGroup[] {
  if (events.length === 0) return [];

  const groups: TimelineGroup[] = [];

  for (const event of events) {
    const { groupIdentity, stepId, attemptNumber, iterationIndex } =
      getEventGroupIdentity(event);
    const current = groups[groups.length - 1];

    if (current && current.groupIdentity === groupIdentity) {
      current.events.push(event);
    } else {
      groups.push({
        key: `${groupIdentity}#${groups.length}`,
        groupIdentity,
        stepId,
        attemptNumber,
        iterationIndex,
        events: [event],
      });
    }
  }

  return groups;
}
