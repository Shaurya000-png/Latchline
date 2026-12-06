// Pure-logic tests: no database required.
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeLevels } from "../src/dag.js";
import { pickCurrentAttempts, STATUS_PRIORITY } from "../src/state.js";
import { resolveTemplates } from "../src/template.js";
import { workerConfigFromEnv } from "../src/worker.js";
import type { StepExecutionRow, StepStatus, WorkflowPlan } from "../src/types.js";

// ---------------------------------------------------------------------------
// DAG levels
// ---------------------------------------------------------------------------
test("computeLevels: diamond resolves into three levels", () => {
  const plan: WorkflowPlan = {
    steps: [
      { id: "a", type: "task" },
      { id: "b", type: "task", depends_on: ["a"] },
      { id: "c", type: "task", depends_on: ["a"] },
      { id: "d", type: "task", depends_on: ["b", "c"] },
    ],
  };
  const levels = computeLevels(plan).map((l) => l.map((s) => s.id));
  assert.deepEqual(levels, [["a"], ["b", "c"], ["d"]]);
});

test("computeLevels: cycle is rejected", () => {
  const plan: WorkflowPlan = {
    steps: [
      { id: "a", type: "task", depends_on: ["b"] },
      { id: "b", type: "task", depends_on: ["a"] },
    ],
  };
  assert.throws(() => computeLevels(plan), /cycle/);
});

test("computeLevels: unknown dependency is rejected", () => {
  const plan: WorkflowPlan = {
    steps: [{ id: "a", type: "task", depends_on: ["ghost"] }],
  };
  assert.throws(() => computeLevels(plan), /unknown step/);
});

test("computeLevels: duplicate step id is rejected", () => {
  const plan: WorkflowPlan = {
    steps: [
      { id: "a", type: "task" },
      { id: "a", type: "task" },
    ],
  };
  assert.throws(() => computeLevels(plan), /duplicate/);
});

// ---------------------------------------------------------------------------
// pickCurrentAttempts — the multi-attempt collapse
// ---------------------------------------------------------------------------
function row(partial: Partial<StepExecutionRow> & { status: StepStatus }): StepExecutionRow {
  return {
    id: String(Math.random()),
    run_id: "r",
    step_id: "s",
    step_type: "task",
    iteration_index: 0,
    attempt_number: 1,
    input: null,
    output: null,
    error: null,
    metadata: {},
    retries: 0,
    available_after: new Date(),
    claimed_by: null,
    lease_expires_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...partial,
  };
}

test("pickCurrentAttempts: succeeded attempt 1 beats cancelled attempt 2 (the production bug MAX() would reintroduce)", () => {
  const picked = pickCurrentAttempts([
    row({ status: "succeeded", attempt_number: 1 }),
    row({ status: "cancelled", attempt_number: 2 }),
  ]);
  assert.equal(picked.length, 1);
  assert.equal(picked[0]!.status, "succeeded");
});

test("pickCurrentAttempts: a queued retry row supersedes an old success", () => {
  const picked = pickCurrentAttempts([
    row({ status: "succeeded", attempt_number: 1 }),
    row({ status: "queued", attempt_number: 2 }),
  ]);
  assert.equal(picked[0]!.status, "queued");
  assert.equal(picked[0]!.attempt_number, 2);
});

test("pickCurrentAttempts: same priority resolves by attempt number", () => {
  const picked = pickCurrentAttempts([
    row({ status: "failed", attempt_number: 1, error: "old" }),
    row({ status: "failed", attempt_number: 2, error: "new" }),
  ]);
  assert.equal(picked[0]!.error, "new");
});

test("pickCurrentAttempts: identity includes step_type — a fan-out parent and its child at iteration 0 never collapse", () => {
  const picked = pickCurrentAttempts([
    row({ status: "awaiting_children", step_type: "for_each" }),
    row({ status: "succeeded", step_type: "for_each_iteration" }),
  ]);
  assert.equal(picked.length, 2);
});

test("STATUS_PRIORITY: live states outrank settled states outrank abandoned states", () => {
  assert.ok(STATUS_PRIORITY.running < STATUS_PRIORITY.awaiting_children);
  assert.ok(STATUS_PRIORITY.awaiting_children < STATUS_PRIORITY.succeeded);
  assert.ok(STATUS_PRIORITY.queued < STATUS_PRIORITY.succeeded);
  assert.ok(STATUS_PRIORITY.succeeded < STATUS_PRIORITY.failed);
  assert.ok(STATUS_PRIORITY.failed < STATUS_PRIORITY.skipped);
  assert.ok(STATUS_PRIORITY.skipped < STATUS_PRIORITY.cancelled);
});

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------
test("resolveTemplates: a full-string template returns the RAW value (arrays stay arrays)", () => {
  const outputs = new Map<string, unknown>([["prep", { items: [1, 2, 3] }]]);
  const resolved = resolveTemplates("{{steps.prep.output.items}}", outputs);
  assert.deepEqual(resolved, [1, 2, 3]);
});

test("resolveTemplates: inline templates interpolate as strings", () => {
  const outputs = new Map<string, unknown>([["prep", { count: 7 }]]);
  const resolved = resolveTemplates("got {{steps.prep.output.count}} items", outputs);
  assert.equal(resolved, "got 7 items");
});

test("resolveTemplates: recurses into objects and arrays", () => {
  const outputs = new Map<string, unknown>([["a", { x: "deep" }]]);
  const resolved = resolveTemplates(
    { nested: ["{{steps.a.output.x}}"], plain: 1 },
    outputs,
  );
  assert.deepEqual(resolved, { nested: ["deep"], plain: 1 });
});

test("resolveTemplates: missing path resolves to undefined, not a crash", () => {
  const resolved = resolveTemplates("{{steps.ghost.output.x}}", new Map());
  assert.equal(resolved, undefined);
});

// ---------------------------------------------------------------------------
// Worker configuration
// ---------------------------------------------------------------------------
test("workerConfigFromEnv: defaults batchSize to 8, allows override, and rejects invalid values", () => {
  const prev = process.env.WORKER_BATCH_SIZE;
  try {
    delete process.env.WORKER_BATCH_SIZE;
    assert.equal(workerConfigFromEnv().batchSize, 8);

    process.env.WORKER_BATCH_SIZE = "4";
    assert.equal(workerConfigFromEnv().batchSize, 4);

    for (const bad of ["0", "-1", "abc", "101", "2.5"]) {
      process.env.WORKER_BATCH_SIZE = bad;
      assert.throws(() => workerConfigFromEnv(), /WORKER_BATCH_SIZE/);
    }
  } finally {
    if (prev !== undefined) process.env.WORKER_BATCH_SIZE = prev;
    else delete process.env.WORKER_BATCH_SIZE;
  }
});
