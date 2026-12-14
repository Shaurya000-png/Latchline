// Pure-logic tests: no database required.
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeLevels } from "../src/dag.js";
import { pickCurrentAttempts, STATUS_PRIORITY } from "../src/state.js";
import { resolveTemplates } from "../src/template.js";
import { workerConfigFromEnv } from "../src/worker.js";
import {
  assertSafeDisposableDatabase,
  getDatabaseUrl,
  getDirectDatabaseUrl,
  newPool,
} from "../src/db.js";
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

// ---------------------------------------------------------------------------
// Database safety & test isolation
// ---------------------------------------------------------------------------
test("assertSafeDisposableDatabase: rejects production, NEON_BRANCH=production, and non-local hosts", () => {
  const prevEnv = process.env.NODE_ENV;
  const prevBranch = process.env.NEON_BRANCH;
  const prevAllow = process.env.ALLOW_REMOTE_DB_RESET;
  try {
    delete process.env.NODE_ENV;
    delete process.env.NEON_BRANCH;
    delete process.env.ALLOW_REMOTE_DB_RESET;

    assert.doesNotThrow(() =>
      assertSafeDisposableDatabase("postgres://postgres:postgres@localhost:5433/engine", "reset"),
    );

    assert.throws(
      () => assertSafeDisposableDatabase("postgres://user:pass@ep-cool-pooler.aws.neon.tech/neondb", "reset"),
      /non-local host/,
    );

    process.env.NEON_BRANCH = "production";
    assert.throws(
      () => assertSafeDisposableDatabase("postgres://postgres:postgres@localhost:5433/engine", "reset"),
      /NEON_BRANCH is production/,
    );
    delete process.env.NEON_BRANCH;

    process.env.NODE_ENV = "production";
    assert.throws(
      () => assertSafeDisposableDatabase("postgres://postgres:postgres@localhost:5433/engine", "reset"),
      /NODE_ENV is production/,
    );
  } finally {
    if (prevEnv !== undefined) process.env.NODE_ENV = prevEnv;
    else delete process.env.NODE_ENV;
    if (prevBranch !== undefined) process.env.NEON_BRANCH = prevBranch;
    else delete process.env.NEON_BRANCH;
    if (prevAllow !== undefined) process.env.ALLOW_REMOTE_DB_RESET = prevAllow;
    else delete process.env.ALLOW_REMOTE_DB_RESET;
  }
});

test("getDirectDatabaseUrl: refuses pooled (-pooler) Neon URL when DATABASE_URL_UNPOOLED is missing", () => {
  const prevUrl = process.env.DATABASE_URL;
  const prevUnpooled = process.env.DATABASE_URL_UNPOOLED;
  try {
    delete process.env.DATABASE_URL_UNPOOLED;
    process.env.DATABASE_URL = "postgres://user:pass@ep-abc-pooler.ap-southeast-1.aws.neon.tech/neondb";
    assert.throws(() => getDirectDatabaseUrl(), /DATABASE_URL_UNPOOLED is required/);

    process.env.DATABASE_URL_UNPOOLED = "postgres://user:pass@ep-abc.ap-southeast-1.aws.neon.tech/neondb";
    assert.equal(
      getDirectDatabaseUrl(),
      "postgres://user:pass@ep-abc.ap-southeast-1.aws.neon.tech/neondb",
    );
  } finally {
    if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl;
    else delete process.env.DATABASE_URL;
    if (prevUnpooled !== undefined) process.env.DATABASE_URL_UNPOOLED = prevUnpooled;
    else delete process.env.DATABASE_URL_UNPOOLED;
  }
});

test("test runner does not auto-load .env.local Neon URL into DATABASE_URL", () => {
  // Under NODE_TEST_CONTEXT, src/db.ts skips .env.local so tests default to local disposable Postgres.
  assert.equal(getDatabaseUrl(), "postgres://postgres:postgres@localhost:5433/engine");
});

test("newPool: fails closed in test context when inherited DATABASE_URL points to a remote host", () => {
  const prevUrl = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = "postgres://secretuser:secretpass@ep-prod-pooler.ap-southeast-1.aws.neon.tech/neondb";
    let caught: unknown;
    try {
      newPool();
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error);
    assert.match(caught.message, /Refusing test database connection against non-local host/);
    assert.doesNotMatch(caught.message, /secretuser|secretpass/);
  } finally {
    if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl;
    else delete process.env.DATABASE_URL;
  }
});
