import test from "node:test";
import assert from "node:assert/strict";
import { buildTimelineGroups } from "../web/src/timeline.js";
import type { StepExecutionEventRow } from "../web/src/types.js";

function makeEvent(
  overrides: Partial<StepExecutionEventRow> &
    Pick<StepExecutionEventRow, "id" | "step_id" | "event_type" | "created_at">,
): StepExecutionEventRow {
  return {
    step_execution_id: `exec-${overrides.step_id}`,
    run_id: "run-1",
    iteration_index: -1,
    attempt_number: 1,
    claimed_by: "worker-1",
    ...overrides,
  };
}

function assertExactPreservation(
  input: StepExecutionEventRow[],
  groups: ReturnType<typeof buildTimelineGroups>,
) {
  const flattened = groups.flatMap((g) => g.events);
  assert.equal(flattened.length, input.length, "output event count must match input");
  assert.deepEqual(
    flattened.map((e) => e.id),
    input.map((e) => e.id),
    "output sequence must match authoritative input order",
  );
  for (let i = 0; i < input.length; i += 1) {
    assert.deepEqual(flattened[i], input[i], `event at index ${i} must be unchanged`);
  }
  const uniqueKeys = new Set(groups.map((g) => g.key));
  assert.equal(uniqueKeys.size, groups.length, "group keys must be unique");
}

test("Test 1: interleaved events preserve exact chronology (A1 -> B1 -> A2 -> B2)", () => {
  const input: StepExecutionEventRow[] = [
    makeEvent({ id: "1", step_id: "step-a", event_type: "running", created_at: "2026-12-06T10:00:01.000Z" }),
    makeEvent({ id: "2", step_id: "step-b", event_type: "running", created_at: "2026-12-06T10:00:02.000Z" }),
    makeEvent({ id: "3", step_id: "step-a", event_type: "succeeded", created_at: "2026-12-06T10:00:03.000Z" }),
    makeEvent({ id: "4", step_id: "step-b", event_type: "succeeded", created_at: "2026-12-06T10:00:04.000Z" }),
  ];

  const groups = buildTimelineGroups(input);
  assert.equal(groups.length, 4);
  assert.deepEqual(
    groups.map((g) => g.stepId),
    ["step-a", "step-b", "step-a", "step-b"],
  );
  assertExactPreservation(input, groups);
});

test("Test 2: contiguous events of the same step and attempt are grouped together", () => {
  const input: StepExecutionEventRow[] = [
    makeEvent({ id: "1", step_id: "step-a", attempt_number: 1, event_type: "queued", created_at: "2026-12-06T10:00:01.000Z" }),
    makeEvent({ id: "2", step_id: "step-a", attempt_number: 1, event_type: "claimed", created_at: "2026-12-06T10:00:02.000Z" }),
    makeEvent({ id: "3", step_id: "step-a", attempt_number: 1, event_type: "succeeded", created_at: "2026-12-06T10:00:03.000Z" }),
    makeEvent({ id: "4", step_id: "step-b", attempt_number: 1, event_type: "queued", created_at: "2026-12-06T10:00:04.000Z" }),
    makeEvent({ id: "5", step_id: "step-b", attempt_number: 1, event_type: "succeeded", created_at: "2026-12-06T10:00:05.000Z" }),
  ];

  const groups = buildTimelineGroups(input);
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups[0]!.events.map((e) => e.id),
    ["1", "2", "3"],
  );
  assert.deepEqual(
    groups[1]!.events.map((e) => e.id),
    ["4", "5"],
  );
  assertExactPreservation(input, groups);
});

test("Test 3: authoritative API order wins when it differs from created_at timestamps", () => {
  const input: StepExecutionEventRow[] = [
    makeEvent({ id: "1", step_id: "step-a", event_type: "running", created_at: "2026-12-06T10:00:03.000Z" }),
    makeEvent({ id: "2", step_id: "step-b", event_type: "running", created_at: "2026-12-06T10:00:01.000Z" }),
    makeEvent({ id: "3", step_id: "step-a", event_type: "succeeded", created_at: "2026-12-06T10:00:04.000Z" }),
    makeEvent({ id: "4", step_id: "step-b", event_type: "succeeded", created_at: "2026-12-06T10:00:02.000Z" }),
  ];

  const groups = buildTimelineGroups(input);
  assert.equal(groups.length, 4);
  assertExactPreservation(input, groups);
});

test("Test 4: equal timestamps preserve deterministic authoritative API order", () => {
  const sameTs = "2026-12-06T10:00:05.000Z";
  const input: StepExecutionEventRow[] = [
    makeEvent({ id: "10", step_id: "step-a", event_type: "queued", created_at: sameTs }),
    makeEvent({ id: "11", step_id: "step-b", event_type: "queued", created_at: sameTs }),
    makeEvent({ id: "12", step_id: "step-a", event_type: "succeeded", created_at: sameTs }),
    makeEvent({ id: "13", step_id: "step-b", event_type: "succeeded", created_at: sameTs }),
  ];

  const groups = buildTimelineGroups(input);
  assert.equal(groups.length, 4);
  assertExactPreservation(input, groups);
});

test("Test 5: missing step_id, attempt_number, or iteration_index are preserved safely", () => {
  const input = [
    makeEvent({
      id: "20",
      step_id: "",
      attempt_number: Number.NaN,
      iteration_index: -1,
      event_type: "run_started",
      created_at: "2026-12-06T10:00:01.000Z",
    }),
    makeEvent({
      id: "21",
      step_id: "step-a",
      attempt_number: 1,
      iteration_index: -1,
      event_type: "running",
      created_at: "2026-12-06T10:00:02.000Z",
    }),
  ] as StepExecutionEventRow[];

  const groups = buildTimelineGroups(input);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.stepId, null);
  assert.equal(groups[0]!.attemptNumber, null);
  assert.equal(groups[0]!.iterationIndex, null);
  assertExactPreservation(input, groups);
});

test("Test 6 & 7: multiple steps, attempts, and fan-out iterations keep non-contiguous groups separate", () => {
  const input: StepExecutionEventRow[] = [
    makeEvent({ id: "30", step_id: "crunch", attempt_number: 1, iteration_index: 0, event_type: "running", created_at: "2026-12-06T10:00:01.000Z" }),
    makeEvent({ id: "31", step_id: "crunch", attempt_number: 1, iteration_index: 1, event_type: "running", created_at: "2026-12-06T10:00:01.000Z" }),
    makeEvent({ id: "32", step_id: "crunch", attempt_number: 1, iteration_index: 0, event_type: "failed", created_at: "2026-12-06T10:00:02.000Z" }),
    makeEvent({ id: "33", step_id: "crunch", attempt_number: 2, iteration_index: 0, event_type: "queued", created_at: "2026-12-06T10:00:03.000Z" }),
    makeEvent({ id: "34", step_id: "crunch", attempt_number: 2, iteration_index: 0, event_type: "succeeded", created_at: "2026-12-06T10:00:04.000Z" }),
    makeEvent({ id: "35", step_id: "crunch", attempt_number: 1, iteration_index: 1, event_type: "succeeded", created_at: "2026-12-06T10:00:05.000Z" }),
  ];

  const groups = buildTimelineGroups(input);
  assert.equal(groups.length, 5);
  assert.deepEqual(
    groups.map((g) => ({
      stepId: g.stepId,
      attempt: g.attemptNumber,
      iter: g.iterationIndex,
      ids: g.events.map((e) => e.id),
    })),
    [
      { stepId: "crunch", attempt: 1, iter: 0, ids: ["30"] },
      { stepId: "crunch", attempt: 1, iter: 1, ids: ["31"] },
      { stepId: "crunch", attempt: 1, iter: 0, ids: ["32"] },
      { stepId: "crunch", attempt: 2, iter: 0, ids: ["33", "34"] },
      { stepId: "crunch", attempt: 1, iter: 1, ids: ["35"] },
    ],
  );
  assertExactPreservation(input, groups);
});
