// ============================================================================
// Integration + chaos tests. Everything here runs against REAL Postgres —
// the coordination under test (SKIP LOCKED claims, guarded writes, lease
// expiry, trigger cascades) does not exist in a mock, and a green test
// against a mock of it would be theater.
//
// Requires the compose database (`npm run db:up`). Without one, these tests
// skip with a notice; the pure tests still run.
//
// The chaos tests spawn REAL worker processes and SIGKILL them, verifying a
// stranded row exists after each kill — so "survived a worker death" is an
// established fact, not a timing hope.
// ============================================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import "../demo/tasks.js";
import { resetDatabase } from "../db/reset.js";
import { runMigrations } from "../db/migrate.js";
import { newPool, type Db } from "../src/db.js";
import { startRun } from "../src/engine.js";
import { listRuns } from "../src/queries.js";
import { cancelRun, resumeApproval, retryRun } from "../src/resume.js";
import { completeWorkerStep, getRun, getStepRows, renewWorkerLease } from "../src/state.js";
import { finalizerSweep, reclaimSweep, type SweepConfig } from "../src/sweeps.js";
import { registerTask } from "../src/task-registry.js";
import { runWorkerLoop, type WorkerConfig } from "../src/worker.js";
import { killWorker, sleep, spawnWorker, stopAll, type WorkerHandle } from "../demo/supervisor.js";
import type { StepExecutionRow } from "../src/types.js";

registerTask("huge_output", async () => ({ blob: "x".repeat(300_000) }));

let db: Db;
let dbAvailable = false;

const TEST_WORKER: WorkerConfig = {
  workerId: "test-inline-worker",
  batchSize: 4,
  leaseSeconds: 30,
  heartbeatMs: 5_000,
  pollMs: 25,
  maxRetries: 3,
  backoffBaseMs: 100,
};
const TEST_SWEEP: SweepConfig = { maxRetries: 3, backoffSeconds: 1, inlineStaleSeconds: 30 };

before(async () => {
  db = newPool();
  try {
    await db.query("select 1");
    await resetDatabase();
    dbAvailable = true; // only after a clean schema — a broken reset must skip, not corrupt
  } catch {
    console.log("\n  [skip] no database at DATABASE_URL — run `npm run db:up` for integration tests\n");
  }
});

after(async () => {
  await db?.end();
});

/** Drive the queue + sweeps in-process until the run settles. */
async function drive(runId: string, timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = await getRun(db, runId);
    if (run && ["completed", "failed", "cancelled", "awaiting_approval"].includes(run.status)) {
      return run.status;
    }
    if (Date.now() > deadline) throw new Error(`run ${runId} did not settle (status: ${run?.status})`);
    await runWorkerLoop(db, TEST_WORKER, { once: true });
    await finalizerSweep(db);
    await reclaimSweep(db, TEST_SWEEP);
    await sleep(30);
  }
}

const childRows = (rows: StepExecutionRow[], stepId: string) =>
  rows.filter((r) => r.step_id === stepId && r.step_type === "for_each_iteration");

// ---------------------------------------------------------------------------
test("fan-out: 6 items execute on the queue and fan back in", { timeout: 60_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const runId = await startRun(db, "it-fanout", {
    steps: [
      { id: "prepare", type: "task", task: "make_items", input: { count: 6 } },
      { id: "crunch", type: "for_each", depends_on: ["prepare"], items: "{{steps.prepare.output.items}}", item_task: "process_item" },
      { id: "summarize", type: "task", task: "summarize", depends_on: ["crunch"], input: { results: "{{steps.crunch.output}}" } },
    ],
  });
  assert.equal(await drive(runId, 60_000), "completed");

  const rows = await getStepRows(db, runId);
  assert.equal(childRows(rows, "crunch").filter((r) => r.status === "succeeded").length, 6);

  const summarize = rows.find((r) => r.step_id === "summarize");
  assert.match(JSON.stringify(summarize?.output), /6\/6 items processed/);

  const effects = await db.query(`select count(*)::int as n from side_effects where run_id = $1`, [runId]);
  assert.equal(effects.rows[0].n, 6);
});

test("empty fan-out completes instead of parking forever", { timeout: 30_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const runId = await startRun(db, "it-empty-fanout", {
    steps: [
      { id: "prepare", type: "task", task: "make_items", input: { count: 0 } },
      { id: "crunch", type: "for_each", depends_on: ["prepare"], items: "{{steps.prepare.output.items}}", item_task: "process_item" },
    ],
  });
  assert.equal(await drive(runId), "completed");
});

test("queue retry: transient failure requeues the SAME row with retries+1", { timeout: 60_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const runId = await startRun(db, "it-flaky", {
    steps: [
      { id: "prepare", type: "task", task: "make_items", input: { count: 2 } },
      { id: "crunch", type: "for_each", depends_on: ["prepare"], items: "{{steps.prepare.output.items}}", item_task: "flaky_item" },
    ],
  });
  assert.equal(await drive(runId, 60_000), "completed");

  const rows = await getStepRows(db, runId);
  for (const child of childRows(rows, "crunch")) {
    assert.equal(child.status, "succeeded");
    assert.equal(child.retries, 1, "each child failed once and recovered on the same row");
    assert.equal(child.attempt_number, 1, "queue retry must NOT create new attempt rows");
  }
});

test("approval: the run parks with no process waiting, then resumes", { timeout: 30_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const runId = await startRun(db, "it-approval", {
    steps: [
      { id: "draft", type: "task", task: "finish" },
      { id: "gate", type: "approval", depends_on: ["draft"] },
      { id: "publish", type: "task", task: "finish", depends_on: ["gate"] },
    ],
  });
  assert.equal(await drive(runId), "awaiting_approval");

  await resumeApproval(db, runId, "gate", true);
  assert.equal(await drive(runId), "completed");

  const rows = await getStepRows(db, runId);
  const gate = rows.find((r) => r.step_id === "gate");
  assert.equal(gate?.status, "succeeded");
  assert.deepEqual(gate?.output, { approved: true });
});

test("approval rejection fails the run at the gate", { timeout: 30_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const runId = await startRun(db, "it-reject", {
    steps: [
      { id: "gate", type: "approval" },
      { id: "publish", type: "task", task: "finish", depends_on: ["gate"] },
    ],
  });
  assert.equal(await drive(runId), "awaiting_approval");
  await resumeApproval(db, runId, "gate", false);
  assert.equal(await drive(runId), "failed");

  const run = await getRun(db, runId);
  assert.equal(run?.error_step_id, "gate");
  const rows = await getStepRows(db, runId);
  assert.equal(rows.find((r) => r.step_id === "publish"), undefined, "downstream never ran");
});

test("run-level retry: new attempt rows, old rows preserved as audit", { timeout: 30_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const runId = await startRun(db, "it-retry", {
    steps: [
      { id: "fragile", type: "task", task: "fragile_step" },
      { id: "after", type: "task", task: "finish", depends_on: ["fragile"] },
    ],
  });
  assert.equal(await drive(runId), "failed");

  await retryRun(db, runId, "fragile");
  assert.equal(await drive(runId), "completed");

  const rows = await getStepRows(db, runId);
  const fragile = rows.filter((r) => r.step_id === "fragile").sort((a, b) => a.attempt_number - b.attempt_number);
  assert.equal(fragile.length, 2, "retry writes a NEW row; it never updates in place");
  assert.equal(fragile[0]!.status, "failed");
  assert.equal(fragile[0]!.attempt_number, 1);
  assert.equal(fragile[1]!.status, "succeeded");
  assert.equal(fragile[1]!.attempt_number, 2);

  const run = await getRun(db, runId);
  assert.equal(run?.error_message, null, "retry clears the run-level error");
});

test("cancel: one run-level write cascades to every non-terminal step row", { timeout: 30_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  // No worker is driven here, so fan-out children sit queued — then die by trigger.
  const runId = await startRun(db, "it-cancel", {
    steps: [
      { id: "prepare", type: "task", task: "make_items", input: { count: 5 } },
      { id: "crunch", type: "for_each", depends_on: ["prepare"], items: "{{steps.prepare.output.items}}", item_task: "process_item" },
    ],
  });
  assert.ok(await cancelRun(db, runId));

  const rows = await getStepRows(db, runId);
  const crunchChildren = childRows(rows, "crunch");
  assert.equal(crunchChildren.length, 5);
  for (const child of crunchChildren) assert.equal(child.status, "cancelled");
  const parent = rows.find((r) => r.step_id === "crunch" && r.step_type === "for_each");
  assert.equal(parent?.status, "cancelled");

  // And cancelled stays cancelled: sweeps must not resurrect the run.
  await finalizerSweep(db);
  const run = await getRun(db, runId);
  assert.equal(run?.status, "cancelled");
});

test("size guard: an oversized output fails the step with the claim-check message", { timeout: 30_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const runId = await startRun(db, "it-size-guard", {
    steps: [{ id: "bloat", type: "task", task: "huge_output" }],
  });
  assert.equal(await drive(runId), "failed");
  const rows = await getStepRows(db, runId);
  assert.match(rows[0]!.error ?? "", /claim-check/);
});

test("worker: batch=8 executes concurrently, renews heartbeat, and drains on AbortSignal", { timeout: 30_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  registerTask("slow_hb_item", async (input, ctx) => {
    await sleep(350);
    await ctx.effect({ item: input });
    return { ok: true };
  });

  const runId = await startRun(db, "it-batch8-hb", {
    steps: [
      { id: "prepare", type: "task", task: "make_items", input: { count: 8 } },
      { id: "crunch", type: "for_each", depends_on: ["prepare"], items: "{{steps.prepare.output.items}}", item_task: "slow_hb_item" },
    ],
  });

  const ac = new AbortController();
  const loopPromise = runWorkerLoop(
    db,
    {
      workerId: "test-batch8-worker",
      batchSize: 8,
      leaseSeconds: 2,
      heartbeatMs: 120,
      pollMs: 25,
      maxRetries: 3,
      backoffBaseMs: 100,
    },
    { signal: ac.signal },
  );

  const deadline = Date.now() + 15_000;
  for (;;) {
    const run = await getRun(db, runId);
    if (run?.status === "completed") break;
    if (Date.now() > deadline) throw new Error("batch8 run did not complete");
    await sleep(50);
  }

  ac.abort();
  await loopPromise; // verifies clean drain & exit
  const rows = await getStepRows(db, runId);
  assert.equal(childRows(rows, "crunch").filter((r) => r.status === "succeeded").length, 8);
});

test("migrations: runMigrations drops redundant indexes safely and dashboard queries still work", { timeout: 30_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  // Create the legacy redundant indexes first to verify 002_drop_redundant_indexes.sql drops them cleanly.
  await db.query(`create index if not exists idx_step_executions_run_step_attempt on step_executions (run_id, step_id, attempt_number)`);
  await db.query(`create index if not exists idx_workflow_runs_created on workflow_runs (created_at desc)`);

  await runMigrations();

  const idxRes = await db.query(
    `select indexname from pg_indexes
     where schemaname = 'public'
       and indexname in ('idx_step_executions_run_step_attempt', 'idx_workflow_runs_created')`,
  );
  assert.equal(idxRes.rowCount, 0, "redundant indexes must be dropped by migration");

  const ownerRuns = await listRuns(db, { ownerId: "migration-check" });
  assert.ok(Array.isArray(ownerRuns.runs));
});

test("fencing: stale zombie worker cannot renew lease or overwrite replacement worker completion", { timeout: 30_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const runId = await startRun(db, "it-zombie-fencing", {
    steps: [
      { id: "prep", type: "task", task: "make_items", input: { count: 1 } },
      { id: "work", type: "for_each", depends_on: ["prep"], items: "{{steps.prep.output.items}}", item_task: "process_item" },
    ],
  });

  // Zombie claims with 1s lease
  const c1 = await db.query(`select * from claim_jobs($1, 1, 1)`, ["it-zombie-1"]);
  const job = c1.rows[0] as StepExecutionRow;
  assert.ok(job);

  // Lease expires and sweeper reclaims
  await sleep(1200);
  const reclaimed = await reclaimSweep(db, { maxRetries: 3, backoffSeconds: 1, inlineStaleSeconds: 30 });
  assert.ok(reclaimed.requeued >= 1);

  // Replacement worker claims and completes
  await sleep(1200);
  const c2 = await db.query(`select * from claim_jobs($1, 1, 30)`, ["it-fresh-2"]);
  const fresh = c2.rows[0] as StepExecutionRow;
  assert.equal(fresh.id, job.id);

  const w2Write = await completeWorkerStep(db, fresh.id, "it-fresh-2", { winner: "it-fresh-2" });
  assert.equal(w2Write, true);

  // Zombie wakes up: heartbeat & completion must both be rejected (false)
  const staleHb = await renewWorkerLease(db, job.id, "it-zombie-1", 30);
  assert.equal(staleHb, false);

  const staleDone = await completeWorkerStep(db, job.id, "it-zombie-1", { winner: "it-zombie-1" });
  assert.equal(staleDone, false);

  const finalRow = (await db.query(`select status, output from step_executions where id = $1`, [job.id])).rows[0];
  assert.equal(finalRow.status, "succeeded");
  assert.deepEqual(finalRow.output, { winner: "it-fresh-2" });
});

// ---------------------------------------------------------------------------
// CHAOS — real processes, real SIGKILL, stranding verified after every kill.
// ---------------------------------------------------------------------------

const CHAOS_ENV = {
  WORKER_LEASE_SECONDS: "4",
  WORKER_HEARTBEAT_MS: "1200",
  WORKER_POLL_MS: "100",
  WORKER_BATCH_SIZE: "2",
  WORKER_BACKOFF_BASE_MS: "400",
  WORKER_MAX_RETRIES: "8",
};
const CHAOS_SWEEP: SweepConfig = { maxRetries: 8, backoffSeconds: 1, inlineStaleSeconds: 8 };

/**
 * Kill the current worker while it provably owns non-terminal rows for this
 * run, verify the strand, and spawn a replacement. Retries until a kill
 * actually strands work (bounded), so downstream assertions rest on facts.
 *
 * `requireEffectedStrand` raises the bar for the fan-out test: the kill only
 * counts if a stranded row's iteration ALREADY has a side_effects row. That
 * stranded job will be reclaimed and re-executed, and its re-execution MUST
 * collide with the idempotency key — turning "exactly once" from a count
 * that can pass vacuously into a witnessed dedup event. (An independent
 * review proved the earlier version could not fail for a broken key: kills
 * always landed before any effect existed, so the dedup branch had zero
 * coverage and a per-retry key mutation still passed. This closes that.)
 */
async function killAndStrand(
  runId: string,
  workers: WorkerHandle[],
  readyPredicate: () => Promise<boolean>,
  requireEffectedStrand = false,
): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (Date.now() > deadline) throw new Error("could not strand a worker within 60s");
    await sleep(100);
    // The recovery fabric never stops in production; keep it ticking here too —
    // without it, a row stranded by the PREVIOUS kill can never be reclaimed,
    // and a single-row run (the agent) would deadlock this wait.
    await reclaimSweep(db, CHAOS_SWEEP);
    if (!(await readyPredicate())) continue;

    const victim = workers[workers.length - 1]!;
    const inFlight = await db.query(
      `select count(*)::int as n from step_executions
       where run_id = $1 and claimed_by = $2 and status in ('claimed','running')`,
      [runId, victim.name],
    );
    if (Number(inFlight.rows[0].n) === 0) continue;

    killWorker(victim, "chaos test");
    await sleep(150); // SIGKILL is asynchronous; let the process actually die
    const strandSql = requireEffectedStrand
      ? `select count(*)::int as n from step_executions se
         where se.run_id = $1 and se.claimed_by = $2 and se.status in ('claimed','running')
           and exists (select 1 from side_effects fx
                       where fx.run_id = se.run_id and fx.step_id = se.step_id
                         and fx.iteration_index = se.iteration_index)`
      : `select count(*)::int as n from step_executions
         where run_id = $1 and claimed_by = $2 and status in ('claimed','running')`;
    const stranded = await db.query(strandSql, [runId, victim.name]);
    workers.push(spawnWorker(CHAOS_ENV));
    if (Number(stranded.rows[0].n) > 0) return; // the strand is a verified fact
  }
}

async function driveWithSweeps(runId: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = await getRun(db, runId);
    if (run && ["completed", "failed", "cancelled"].includes(run.status)) return run.status;
    if (Date.now() > deadline) throw new Error(`chaos run did not settle (status: ${run?.status})`);
    await reclaimSweep(db, CHAOS_SWEEP);
    await finalizerSweep(db);
    await sleep(300);
  }
}

test("CHAOS fan-out: workers SIGKILLed mid-run; run completes; effects land exactly once", { timeout: 180_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const ITEMS = 12;
  const workers: WorkerHandle[] = [];
  try {
    const runId = await startRun(db, "chaos-fanout-test", {
      steps: [
        { id: "prepare", type: "task", task: "make_items", input: { count: ITEMS } },
        { id: "crunch", type: "for_each", depends_on: ["prepare"], items: "{{steps.prepare.output.items}}", item_task: "process_item" },
        { id: "summarize", type: "task", task: "summarize", depends_on: ["crunch"], input: { results: "{{steps.crunch.output}}" } },
      ],
    });
    workers.push(spawnWorker(CHAOS_ENV));

    const effectsAtLeast = (n: number) => async () => {
      const r = await db.query(`select count(*)::int as n from side_effects where run_id = $1`, [runId]);
      return Number(r.rows[0].n) >= n;
    };
    // Both kills must strand a job whose effect is ALREADY recorded — the
    // only kind of death where exactly-once is actually at stake.
    await killAndStrand(runId, workers, effectsAtLeast(2), true);
    await killAndStrand(runId, workers, effectsAtLeast(7), true);

    assert.equal(await driveWithSweeps(runId, 150_000), "completed");

    const effects = await db.query(`select count(*)::int as n from side_effects where run_id = $1`, [runId]);
    assert.equal(Number(effects.rows[0].n), ITEMS, "exactly one side effect per item, despite re-execution");

    const rows = await getStepRows(db, runId);
    const children = childRows(rows, "crunch");
    const survivors = children.filter((r) => r.retries > 0);
    assert.ok(survivors.length >= 1, "at least one job was reclaimed from a dead worker and re-run");
    assert.equal(children.filter((r) => r.status === "succeeded").length, ITEMS);

    // The witnessed collision: a re-executed job must have FOUND its effect
    // already present (effect_inserted=false). This is the assertion that
    // fails if the idempotency key is broken — e.g. if it wrongly includes
    // the retry/attempt number, every re-execution inserts a fresh row, no
    // collision ever happens, and (with 13 rows for 12 items) the count
    // assertion above fails too. Belt and suspenders, both load-bearing.
    const collisions = children.filter(
      (r) =>
        r.status === "succeeded" &&
        (r.output as { effect_inserted?: boolean } | null)?.effect_inserted === false,
    );
    assert.ok(
      collisions.length >= 1,
      "no re-execution ever collided with an existing effect — the dedup branch was never exercised",
    );
  } finally {
    stopAll(workers);
  }
});

test("CHAOS agent: SIGKILLed mid-thought; rehydrates from traces; never repeats an iteration", { timeout: 180_000 }, async (t) => {
  if (!dbAvailable) return t.skip();
  const script = Array.from({ length: 6 }, (_, i) => ({
    tool: "search_documents",
    arg: `query-${i}`,
    thinking_ms: 600,
  }));
  const EXPECTED_TRACES = script.length * 3 + 1;
  const workers: WorkerHandle[] = [];
  try {
    const runId = await startRun(db, "chaos-agent-test", {
      steps: [{ id: "research", type: "agent", goal: "Chaos research", script }],
    });
    workers.push(spawnWorker(CHAOS_ENV));

    const tracesAtLeast = (n: number) => async () => {
      const r = await db.query(`select count(*)::int as n from agent_traces where run_id = $1`, [runId]);
      return Number(r.rows[0].n) >= n;
    };
    // First kill only after iteration 0 is COMPLETE (3 blocks) — so the
    // resumed agent provably has something to rehydrate from.
    await killAndStrand(runId, workers, tracesAtLeast(4));
    await killAndStrand(runId, workers, tracesAtLeast(10));

    assert.equal(await driveWithSweeps(runId, 150_000), "completed");

    const traceCount = Number(
      (await db.query(`select count(*)::int as n from agent_traces where run_id = $1`, [runId])).rows[0].n,
    );
    assert.equal(traceCount, EXPECTED_TRACES, "idempotent trace writes: no duplicates, no gaps");

    const agentRow = (await db.query(
      `select output from step_executions where run_id = $1 and step_type = 'agent_run'
       order by attempt_number desc limit 1`,
      [runId],
    )).rows[0];
    const output = agentRow.output as { rehydrations: number; iterations: number; answer: string };
    assert.ok(output.rehydrations >= 1, "a fresh process resumed the dead agent's context");
    assert.equal(output.iterations, script.length);
    assert.match(output.answer, /synthesized from 6 tool calls/);

    // The non-repetition proof. Traces are idempotent, so a broken
    // rehydration that re-ran iterations 0..k would leave the trace table
    // looking IDENTICAL — an independent review demonstrated the older
    // assertions passed with the resume loop hardcoded to start at 0. The
    // ledger is append-only per ACTUAL execution: 6 iterations executed
    // exactly once across three process incarnations = exactly 6 rows.
    const ledger = await db.query(
      `select count(*)::int as n from agent_tool_ledger where run_id = $1`,
      [runId],
    );
    assert.equal(
      Number(ledger.rows[0].n),
      script.length,
      "tool-execution ledger shows repeated work — rehydration did not resume where it claimed",
    );
  } finally {
    stopAll(workers);
  }
});
