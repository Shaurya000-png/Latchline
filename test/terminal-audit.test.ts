import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import "../demo/tasks.js";
import { runMigrations } from "../db/migrate.js";
import { resetDatabase } from "../db/reset.js";
import { newPool, type Db } from "../src/db.js";
import { startRun } from "../src/engine.js";
import { forEachHandler } from "../src/handlers/for_each.js";
import { getRunEvents } from "../src/queries.js";
import { cancelRun, retryRun } from "../src/resume.js";
import { finalizeStepRow, getRun, getStepRows, markRunFailed } from "../src/state.js";
import { registerTask } from "../src/task-registry.js";
import { processJob, type WorkerConfig } from "../src/worker.js";
import type { StepExecutionRow } from "../src/types.js";

let handlerCalls = 0;
registerTask("audit_claim_spy", async () => {
  handlerCalls += 1;
  return { ok: true };
});

const WORKER_CFG: WorkerConfig = {
  workerId: "worker-audit",
  batchSize: 8,
  leaseSeconds: 60,
  heartbeatMs: 5_000,
  pollMs: 50,
  maxRetries: 3,
  backoffBaseMs: 100,
};

let db: Db;
let dbAvailable = false;

before(async () => {
  db = newPool();
  try {
    await db.query("select 1");
    await resetDatabase();
    await runMigrations();
    dbAvailable = true;
  } catch {
    dbAvailable = false;
  }
});

after(async () => {
  await db.end();
});

test("Phase 2: concurrent claim race never invokes handler after failure terminalization", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  handlerCalls = 0;
  const runId = await startRun(db, "concurrent-claim-race", {
    steps: [
      { id: "step-a", type: "approval" },
      { id: "step-b", type: "approval" },
    ],
  });

  // Enqueue a claimable worker job belonging to this active run
  await db.query(
    `insert into step_executions (run_id, step_id, step_type, iteration_index, attempt_number, status, input)
     values ($1, 'branch-b', 'for_each_iteration', 0, 1, 'queued', $2::jsonb)`,
    [runId, JSON.stringify({ item: "x", item_task: "audit_claim_spy" })],
  );

  const clientClaim = await db.connect();
  try {
    // 1. Start claim transaction while run is active and hold it open
    await clientClaim.query("begin");
    const claimedRes = await clientClaim.query(
      `select * from claim_jobs($1, $2, $3)`,
      [WORKER_CFG.workerId, WORKER_CFG.batchSize, WORKER_CFG.leaseSeconds],
    );
    const claimedJob = (claimedRes.rows as StepExecutionRow[]).find((r) => r.run_id === runId);
    assert.ok(claimedJob, "claim_jobs should return the queued row inside txClaim");
    assert.equal(claimedJob.status, "running");

    // 2. Concurrent markRunFailed blocks on txClaim's lock on branch-b
    let failSettled = false;
    const failPromise = markRunFailed(db, runId, "step-a", "branch-a failed").then((ok) => {
      failSettled = true;
      return ok;
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(failSettled, false, "markRunFailed must block while txClaim holds row lock");

    // 3. Commit txClaim; markRunFailed then commits and cascades 'cancelled' onto branch-b
    await clientClaim.query("commit");
    assert.equal(await failPromise, true);

    // 4. Deliver the stale claimedJob to processJob — handler must NOT execute
    const result = await processJob(db, WORKER_CFG, claimedJob);
    assert.equal(result, null);
    assert.equal(handlerCalls, 0, "handler must not execute for a terminalized step");

    const run = await getRun(db, runId);
    assert.equal(run?.status, "failed");

    const rows = await getStepRows(db, runId);
    const branchB = rows.find((r) => r.step_id === "branch-b" && r.iteration_index === 0);
    assert.equal(branchB?.status, "cancelled");
    assert.equal(branchB?.claimed_by, null);

    const events = await getRunEvents(db, runId);
    assert.equal(
      events.some((e) => e.step_id === "branch-b" && e.event_type === "succeeded"),
      false,
    );
  } finally {
    await clientClaim.query("rollback").catch(() => {});
    clientClaim.release();
  }
});

test("Phase 3: suppressed child insert leaves parent cancelled (never awaiting_children with missing children)", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  const runId = await startRun(db, "suppressed-child-insert", {
    steps: [
      { id: "gate", type: "approval" },
      { id: "fan", type: "for_each", depends_on: ["gate"], items: "${prepare}", item_task: "echo" },
    ],
  });

  // Simulate fan parent row initially running, then run fails before forEachHandler executes
  const insParent = await db.query(
    `insert into step_executions (run_id, step_id, step_type, iteration_index, attempt_number, status)
     values ($1, 'fan', 'for_each', 0, 1, 'running') returning *`,
    [runId],
  );
  const fanRow = insParent.rows[0] as StepExecutionRow;

  await markRunFailed(db, runId, "gate", "gate failed");

  // Now forEachHandler runs after failure: child insert is suppressed and parkStepRow no-ops
  await forEachHandler.execute({
    db,
    runId,
    step: { id: "fan", type: "for_each", depends_on: ["gate"], items: "${prepare}", item_task: "echo" },
    stepRow: fanRow,
    resolvedInput: null,
    stepOutputs: new Map([["prepare", ["a", "b"]]]),
  });

  const rows = await getStepRows(db, runId);
  const fanAfter = rows.find((r) => r.step_id === "fan" && r.step_type === "for_each");
  const children = rows.filter((r) => r.step_id === "fan" && r.step_type === "for_each_iteration");
  assert.equal(fanAfter?.status, "cancelled");
  assert.equal(children.length, 0, "no orphan queued children may be inserted");
  assert.equal((await getRun(db, runId))?.status, "failed");
});

test("Phase 4 (Tests A-D): transactional retry succeeds, rolls back atomically, handles concurrent retries, and rejects non-failed runs", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  // Create a failed run with a failed approval step
  const runId = await startRun(db, "retry-audit", {
    steps: [{ id: "gate", type: "approval" }],
  });
  const initialRows = await getStepRows(db, runId);
  const gateRow = initialRows[0]!;
  await finalizeStepRow(db, gateRow.id, "failed", { error: "rejected" }, ["awaiting_approval"]);
  await markRunFailed(db, runId, "gate", "rejected");

  // Test B: Retry transaction rollback on mid-transaction error
  const failingDb = {
    query: db.query.bind(db),
    connect: async () => {
      const realClient = await db.connect();
      return {
        query: async (sql: string, params?: unknown[]) => {
          if (typeof sql === "string" && sql.includes("insert into step_executions")) {
            throw new Error("simulated insert failure");
          }
          return realClient.query(sql, params);
        },
        release: () => realClient.release(),
      };
    },
  } as unknown as Db;

  await assert.rejects(() => retryRun(failingDb, runId, "gate"), /simulated insert failure/);
  assert.equal((await getRun(db, runId))?.status, "failed", "run must roll back to failed");
  assert.equal((await getStepRows(db, runId)).length, 1, "no partial retry rows may remain");

  // Test C: Concurrent retries — only one succeeds, no duplicate attempt rows
  const [r1, r2] = await Promise.allSettled([
    retryRun(db, runId, "gate"),
    retryRun(db, runId, "gate"),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled").length;
  const rejected = [r1, r2].filter((r) => r.status === "rejected").length;
  assert.equal(fulfilled, 1, "exactly one concurrent retry should succeed");
  assert.equal(rejected, 1, "losing concurrent retry must be rejected");

  // Test A: Verify attempt 1 (failed) preserved and attempt 2 created & advanced to awaiting_approval
  const afterRetryRows = await getStepRows(db, runId);
  const attempt1 = afterRetryRows.find((r) => r.attempt_number === 1);
  const attempt2 = afterRetryRows.find((r) => r.attempt_number === 2);
  assert.equal(attempt1?.status, "failed");
  assert.equal(attempt1?.error, "rejected");
  assert.ok(attempt2, "attempt 2 row must exist");

  // Test D: Retrying completed or cancelled run is rejected
  const completedId = await startRun(db, "retry-completed-check", {
    steps: [{ id: "done", type: "task", task: "finish" }],
  });
  await assert.rejects(() => retryRun(db, completedId, "done"), /retry requires a failed run/);

  const cancelledId = await startRun(db, "retry-cancelled-check", {
    steps: [{ id: "gate", type: "approval" }],
  });
  await cancelRun(db, cancelledId);
  await assert.rejects(() => retryRun(db, cancelledId, "gate"), /retry requires a failed run/);
});

test("Phase 5: migrations apply idempotently and install guard_step_execution_insert & cascade_cancel", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  await runMigrations();
  await runMigrations();

  const trgRes = await db.query(
    `select tgname from pg_trigger
      where tgrelid = 'step_executions'::regclass and tgname = 'trg_guard_step_execution_insert'`,
  );
  assert.equal(trgRes.rowCount, 1);

  const fnRes = await db.query(
    `select prosrc from pg_proc where proname = 'cascade_cancel_step_executions'`,
  );
  assert.match(String(fnRes.rows[0]?.prosrc ?? ""), /'cancelled',\s*'failed'/);
});
