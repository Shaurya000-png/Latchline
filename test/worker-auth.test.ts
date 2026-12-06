import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import "../demo/tasks.js";
import { runMigrations } from "../db/migrate.js";
import { resetDatabase } from "../db/reset.js";
import { newPool, type Db } from "../src/db.js";
import { startRun } from "../src/engine.js";
import { getRunEvents } from "../src/queries.js";
import { cancelRun } from "../src/resume.js";
import { getRun, getStepRows, markRunFailed } from "../src/state.js";
import { registerTask } from "../src/task-registry.js";
import { processJob, type WorkerConfig } from "../src/worker.js";
import type { StepExecutionRow } from "../src/types.js";

function deferred<T = void>() {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res as (value?: T | PromiseLike<T>) => void;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let spyCalls = 0;
let spyAsyncGate: ReturnType<typeof deferred> | null = null;

registerTask("auth_spy_task", async () => {
  spyCalls += 1;
  if (spyAsyncGate) {
    await spyAsyncGate.promise;
  }
  return { ok: true };
});

registerTask("auth_sync_throw_task", () => {
  spyCalls += 1;
  throw new Error("boom sync");
});

const WORKER_A: WorkerConfig = {
  workerId: "worker-auth-a",
  batchSize: 8,
  leaseSeconds: 60,
  heartbeatMs: 5_000,
  pollMs: 50,
  maxRetries: 3,
  backoffBaseMs: 100,
};

const WORKER_B: WorkerConfig = {
  ...WORKER_A,
  workerId: "worker-auth-b",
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

async function seedClaimedJob(runName: string, workerId: string, taskName: string): Promise<{
  runId: string;
  job: StepExecutionRow;
}> {
  const runId = await startRun(db, runName, {
    steps: [{ id: "gate", type: "approval" }],
  });
  await db.query(
    `insert into step_executions (run_id, step_id, step_type, iteration_index, attempt_number, status, input)
     values ($1, 'branch-b', 'for_each_iteration', 0, 1, 'queued', $2::jsonb)`,
    [runId, JSON.stringify({ item: "x", item_task: taskName })],
  );
  const claimed = await db.query(`select * from claim_jobs($1, 8, 60)`, [workerId]);
  const job = (claimed.rows as StepExecutionRow[]).find(
    (r) => r.run_id === runId && r.step_id === "branch-b",
  );
  assert.ok(job, "expected claimed job");
  return { runId, job };
}

test("Test A: failure wins before authorization -> handler is never invoked", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  spyCalls = 0;
  spyAsyncGate = null;
  const { runId, job } = await seedClaimedJob("auth-fail-first", WORKER_A.workerId, "auth_spy_task");

  const enteredAuth = deferred();
  const proceedAuth = deferred();
  const wrappedDb = {
    query: db.query.bind(db),
    connect: async () => {
      enteredAuth.resolve();
      await proceedAuth.promise;
      return db.connect();
    },
  } as unknown as Db;

  const jobPromise = processJob(wrappedDb, WORKER_A, job);
  try {
    await enteredAuth.promise;

    // Failure commits before worker authorization acquires FOR SHARE
    assert.equal(await markRunFailed(db, runId, "gate", "failed before auth"), true);
  } finally {
    proceedAuth.resolve();
  }

  const res = await jobPromise;
  assert.equal(res, null);
  assert.equal(spyCalls, 0);
  assert.equal((await getRun(db, runId))?.status, "failed");
});

test("Test B: cancellation wins before authorization -> handler is never invoked", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  spyCalls = 0;
  spyAsyncGate = null;
  const { runId, job } = await seedClaimedJob("auth-cancel-first", WORKER_A.workerId, "auth_spy_task");

  const enteredAuth = deferred();
  const proceedAuth = deferred();
  const wrappedDb = {
    query: db.query.bind(db),
    connect: async () => {
      enteredAuth.resolve();
      await proceedAuth.promise;
      return db.connect();
    },
  } as unknown as Db;

  const jobPromise = processJob(wrappedDb, WORKER_A, job);
  try {
    await enteredAuth.promise;

    assert.equal(await cancelRun(db, runId), true);
  } finally {
    proceedAuth.resolve();
  }

  const res = await jobPromise;
  assert.equal(res, null);
  assert.equal(spyCalls, 0);
  assert.equal((await getRun(db, runId))?.status, "cancelled");
});

test("Test C: worker authorization wins first -> failure waits for short auth tx, handler finishes safely without overwriting terminal step", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  spyCalls = 0;
  spyAsyncGate = deferred();
  const { runId, job } = await seedClaimedJob("auth-worker-first", WORKER_A.workerId, "auth_spy_task");

  const authLocked = deferred();
  const releaseAuthCommit = deferred();

  const wrappedDb = {
    query: db.query.bind(db),
    connect: async () => {
      const client = await db.connect();
      return {
        query: async (sql: string, params?: unknown[]) => {
          if (typeof sql === "string" && sql.trim().toLowerCase() === "commit") {
            // At commit time, FOR SHARE + FOR UPDATE are held AND handler has been invoked synchronously
            authLocked.resolve();
            await releaseAuthCommit.promise;
          }
          return client.query(sql, params);
        },
        release: () => client.release(),
      };
    },
  } as unknown as Db;

  const jobPromise = processJob(wrappedDb, WORKER_A, job);
  try {
    await authLocked.promise;

    // Handler was already invoked before auth tx commits
    assert.equal(spyCalls, 1);

    // markRunFailed must block while auth tx holds FOR SHARE + FOR UPDATE
    let failDone = false;
    const failPromise = markRunFailed(db, runId, "gate", "failed after auth").then((ok) => {
      failDone = true;
      return ok;
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(failDone, false, "markRunFailed must wait for short auth commit");

    // Release auth commit; markRunFailed can now commit 'failed' and cancel branch-b
    releaseAuthCommit.resolve();
    assert.equal(await failPromise, true);

    // Now let the in-flight async handler finish; its completion write must no-op
    spyAsyncGate.resolve();
    const res = await jobPromise;
    assert.equal(res, null);
  } finally {
    releaseAuthCommit.resolve();
    spyAsyncGate.resolve();
    await jobPromise.catch(() => {});
  }

  const rows = await getStepRows(db, runId);
  const branchB = rows.find((r) => r.step_id === "branch-b");
  assert.equal(branchB?.status, "cancelled");

  const events = await getRunEvents(db, runId);
  assert.equal(
    events.some((e) => e.step_id === "branch-b" && e.event_type === "succeeded"),
    false,
  );
});

test("Test E: handler throwing synchronously cleans up auth tx/locks and triggers worker retry handling", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  spyCalls = 0;
  spyAsyncGate = null;
  const { runId, job } = await seedClaimedJob("auth-sync-throw", WORKER_A.workerId, "auth_sync_throw_task");

  const res = await processJob(db, WORKER_A, job);
  assert.equal(res, null);
  assert.equal(spyCalls, 1);

  // Verify row was requeued (retries = 1) and no lock remains on workflow_runs
  const rows = await getStepRows(db, runId);
  const branchB = rows.find((r) => r.step_id === "branch-b");
  assert.equal(branchB?.status, "queued");
  assert.equal(branchB?.retries, 1);
  assert.match(String(branchB?.error ?? ""), /boom sync/);

  // Confirm workflow_runs lock was released by immediately cancelling the run
  assert.equal(await cancelRun(db, runId), true);
});

test("Test F: two independent workers authorize tasks on the same run concurrently without blocking each other", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  spyCalls = 0;
  spyAsyncGate = null;
  const runId = await startRun(db, "auth-parallel-workers", {
    steps: [{ id: "gate", type: "approval" }],
  });

  await db.query(
    `insert into step_executions (run_id, step_id, step_type, iteration_index, attempt_number, status, input)
     values
       ($1, 'fan', 'for_each_iteration', 0, 1, 'queued', $2::jsonb),
       ($1, 'fan', 'for_each_iteration', 1, 1, 'queued', $2::jsonb)`,
    [runId, JSON.stringify({ item: "p", item_task: "auth_spy_task" })],
  );

  const claim1 = await db.query(`select * from claim_jobs($1, 1, 60)`, [WORKER_A.workerId]);
  const claim2 = await db.query(`select * from claim_jobs($1, 1, 60)`, [WORKER_B.workerId]);
  const job1 = claim1.rows[0] as StepExecutionRow;
  const job2 = claim2.rows[0] as StepExecutionRow;
  assert.ok(job1 && job2 && job1.id !== job2.id);

  // Hold worker A inside its auth transaction while worker B authorizes completely
  const workerAHolding = deferred();
  const releaseWorkerA = deferred();
  const dbA = {
    query: db.query.bind(db),
    connect: async () => {
      const client = await db.connect();
      return {
        query: async (sql: string, params?: unknown[]) => {
          if (typeof sql === "string" && sql.trim().toLowerCase() === "commit") {
            workerAHolding.resolve();
            await releaseWorkerA.promise;
          }
          return client.query(sql, params);
        },
        release: () => client.release(),
      };
    },
  } as unknown as Db;

  const pA = processJob(dbA, WORKER_A, job1);
  try {
    await workerAHolding.promise;

    // Worker B must complete its authorization and execution while Worker A holds FOR SHARE
    const resB = await processJob(db, WORKER_B, job2);
    assert.deepEqual(resB, { runId, stepId: "fan" });
  } finally {
    releaseWorkerA.resolve();
  }
  const resA = await pA;
  assert.deepEqual(resA, { runId, stepId: "fan" });
});
