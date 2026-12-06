import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import "../../demo/tasks.js";
import { resetDatabase } from "../../db/reset.js";
import { killWorker, sleep, spawnWorker, stopAll, type WorkerHandle } from "../../demo/supervisor.js";
import { newPool, type Db } from "../../src/db.js";
import { startRun } from "../../src/engine.js";
import { completeWorkerStep, renewWorkerLease } from "../../src/state.js";
import { reclaimSweep, startSweeps } from "../../src/sweeps.js";
import { makeTaskContext } from "../../src/task-registry.js";
import type { StepExecutionRow } from "../../src/types.js";
import type {
  ChaosBenchmarkReport,
  ChaosTrialResult,
  FailureEvent,
  InvariantCheck,
  StaleWorkerFencingResult,
} from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));

const TRIALS = 3;
const WORKFLOWS_PER_TRIAL = 40;
const FAN_OUT = 3;
const WORKERS_PER_TRIAL = 4;
const KILL_AT_EFFECTS = [15, 40, 70, 95];

const WORKER_ENV = {
  WORKER_LEASE_SECONDS: "4",
  WORKER_HEARTBEAT_MS: "1200",
  WORKER_POLL_MS: "80",
  WORKER_BATCH_SIZE: "4",
  WORKER_BACKOFF_BASE_MS: "400",
  WORKER_MAX_RETRIES: "6",
};

const SWEEP_CFG = { maxRetries: 6, backoffSeconds: 1, inlineStaleSeconds: 10 };
const KILL_MECHANISM = os.platform() === "win32" ? "TerminateProcess" : "SIGKILL";

async function verifyStaleWorkerFencing(db: Db): Promise<StaleWorkerFencingResult> {
  // Dedicated run to deterministically exercise zombie-worker lease expiry & fencing.
  const runId = await startRun(
    db,
    "zombie-fencing-probe",
    {
      steps: [
        { id: "prep", type: "task", task: "make_items", input: { count: 1 } },
        {
          id: "work",
          type: "for_each",
          depends_on: ["prep"],
          items: "{{steps.prep.output.items}}",
          item_task: "process_item",
        },
      ],
    },
  );

  // 1. Stale worker claims with 1s lease
  const claim1 = await db.query(`select * from claim_jobs($1, 1, 1)`, ["zombie-w1"]);
  const job = claim1.rows[0] as StepExecutionRow | undefined;
  if (!job) throw new Error("zombie fencing setup failed: could not claim job");

  // 2. Allow lease to expire while zombie-w1 is "paused", then reclaim
  await sleep(1250);
  const reclaimed = await reclaimSweep(db, SWEEP_CFG);
  if (reclaimed.requeued < 1) {
    throw new Error("zombie fencing setup failed: expired lease was not reclaimed");
  }

  // 3. Replacement worker reclaims & completes the task
  await sleep(2200); // wait past 2s backoff
  const claim2 = await db.query(`select * from claim_jobs($1, 1, 30)`, ["fresh-w2"]);
  const freshJob = claim2.rows[0] as StepExecutionRow | undefined;
  if (!freshJob || freshJob.id !== job.id) {
    throw new Error("zombie fencing setup failed: replacement worker did not claim reclaimed job");
  }
  const ctx2 = makeTaskContext(db, freshJob);
  await ctx2.effect({ winner: "fresh-w2" });
  const won = await completeWorkerStep(db, freshJob.id, "fresh-w2", { winner: "fresh-w2" });
  if (!won) throw new Error("replacement worker failed to finalize");

  // 4. Stale worker "resumes" and attempts heartbeat + terminal completion
  const hbOk = await renewWorkerLease(db, job.id, "zombie-w1", 30);
  const staleOk = await completeWorkerStep(db, job.id, "zombie-w1", { winner: "zombie-w1-stale" });

  const rowRes = await db.query(`select status, claimed_by, output from step_executions where id = $1`, [job.id]);
  const fxRes = await db.query(`select count(*)::int as n from side_effects where run_id = $1`, [runId]);
  const finalRow = rowRes.rows[0] as { status: string; claimed_by: string | null; output: { winner?: string } };

  const heartbeatRejected = !hbOk;
  const staleCompletionRejected = !staleOk;
  const finalOwnerCleared = finalRow.claimed_by === null;
  const sideEffectCount = Number(fxRes.rows[0]?.n ?? 0);
  const passed =
    heartbeatRejected &&
    staleCompletionRejected &&
    finalOwnerCleared &&
    finalRow.status === "succeeded" &&
    finalRow.output?.winner === "fresh-w2" &&
    sideEffectCount === 1;

  return {
    passed,
    staleWorkerId: "zombie-w1",
    replacementWorkerId: "fresh-w2",
    heartbeatRejected,
    staleCompletionRejected,
    finalOwnerCleared,
    finalStatus: finalRow.status,
    sideEffectCount,
  };
}

async function runChaosTrial(trialNum: number): Promise<ChaosTrialResult> {
  await resetDatabase();
  const db = newPool();
  const workers: WorkerHandle[] = [];
  let reclaimedTasks = 0;

  const stopSweeps = startSweeps(db, SWEEP_CFG, 400, (requeued) => {
    reclaimedTasks += requeued;
  });

  const plan = {
    steps: [
      { id: "prepare", type: "task" as const, task: "make_items", input: { count: FAN_OUT } },
      {
        id: "crunch",
        type: "for_each" as const,
        depends_on: ["prepare"],
        items: "{{steps.prepare.output.items}}",
        item_task: "process_item",
      },
      {
        id: "summarize",
        type: "task" as const,
        task: "summarize",
        depends_on: ["crunch"],
        input: { results: "{{steps.crunch.output}}" },
      },
    ],
  };

  try {
    console.log(`\n=== Chaos Trial ${trialNum}/${TRIALS} (40 workflows x ${FAN_OUT} fan-out) ===`);
    const startedAt = performance.now();

    // Start 4 independent worker child processes
    for (let i = 0; i < WORKERS_PER_TRIAL; i++) {
      workers.push(spawnWorker(WORKER_ENV));
    }

    // Submit 40 workflows
    const runIds: string[] = [];
    for (let i = 0; i < WORKFLOWS_PER_TRIAL; i++) {
      const id = await startRun(db, `chaos-${trialNum}-${i + 1}`, plan);
      runIds.push(id);
    }

    // Inject 4 real worker crashes at staggered side-effect thresholds
    const failureTimeline: FailureEvent[] = [];
    const killThresholds = [...KILL_AT_EFFECTS];
    const deadline = Date.now() + 180_000;

    for (;;) {
      if (Date.now() > deadline) {
        throw new Error(`Trial ${trialNum} timed out waiting for 40 workflows to settle`);
      }
      await sleep(150);

      const fxRes = await db.query(
        `select count(*)::int as n from side_effects where run_id = any($1)`,
        [runIds],
      );
      const effectsCount = Number(fxRes.rows[0]?.n ?? 0);

      if (killThresholds.length > 0 && effectsCount >= killThresholds[0]!) {
        // Find a live worker that Postgres confirms currently owns running/claimed rows
        const activeRes = await db.query(
          `select claimed_by, count(*)::int as n
           from step_executions
           where run_id = any($1) and status in ('claimed','running') and claimed_by is not null
           group by claimed_by
           order by n desc limit 1`,
          [runIds],
        );
        const targetName = activeRes.rows[0]?.claimed_by as string | undefined;
        const victim = workers.find((w) => w.name === targetName && !w.proc.killed && w.proc.exitCode === null);

        if (victim) {
          killThresholds.shift();
          killWorker(victim, `chaos trial ${trialNum} (${effectsCount} effects recorded)`);
          await sleep(150);
          const strandedRes = await db.query(
            `select count(*)::int as n from step_executions
             where run_id = any($1) and claimed_by = $2 and status in ('claimed','running')`,
            [runIds, victim.name],
          );
          const stranded = Number(strandedRes.rows[0]?.n ?? 0);
          failureTimeline.push({
            killNumber: failureTimeline.length + 1,
            workerName: victim.name,
            pid: victim.proc.pid,
            mechanism: KILL_MECHANISM,
            strandedRowsVerified: stranded,
            effectsRecordedAtKill: effectsCount,
            timestamp: new Date().toISOString(),
          });
          // Replace killed worker to keep pool at 4
          workers.push(spawnWorker(WORKER_ENV));
        }
      }

      const doneRes = await db.query(
        `select
           count(*) filter (where status = 'completed')::int as completed,
           count(*) filter (where status in ('failed','cancelled'))::int as failed
         from workflow_runs where id = any($1)`,
        [runIds],
      );
      const completed = Number(doneRes.rows[0]?.completed ?? 0);
      const failed = Number(doneRes.rows[0]?.failed ?? 0);
      if (completed + failed >= WORKFLOWS_PER_TRIAL) break;
    }

    const recoveryDurationMs = Number((performance.now() - startedAt).toFixed(2));
    stopSweeps();
    stopAll(workers);

    // Run deterministic stale-worker fencing verification
    const staleWorkerFencing = await verifyStaleWorkerFencing(db);

    // Verify invariants for the 40 chaos workflows
    const runsRes = await db.query(`select id, status from workflow_runs where id = any($1)`, [runIds]);
    const workflowsRecovered = runsRes.rows.filter((r: any) => r.status === "completed").length;

    const stepsRes = await db.query(
      `select run_id, step_id, step_type, iteration_index, attempt_number, status, retries, output
       from step_executions where run_id = any($1)`,
      [runIds],
    );
    const steps = stepsRes.rows as StepExecutionRow[];
    const nonTerminal = steps.filter(
      (s) => !["succeeded", "failed", "skipped", "cancelled", "dead_letter"].includes(s.status),
    );
    const impossibleTerminal = steps.filter((s) => s.status !== "succeeded");
    const totalRetries = steps.reduce((sum, s) => sum + s.retries, 0);
    const dedupedCollisions = steps.filter(
      (s) =>
        s.step_type === "for_each_iteration" &&
        (s.output as { effect_inserted?: boolean } | null)?.effect_inserted === false,
    ).length;

    // Side-effect completeness & uniqueness check
    const expectedKeys = new Set<string>();
    for (const rId of runIds) {
      for (let i = 0; i < FAN_OUT; i++) expectedKeys.add(`${rId}:crunch:${i}`);
    }
    const fxRows = (
      await db.query(`select idempotency_key from side_effects where run_id = any($1)`, [runIds])
    ).rows as { idempotency_key: string }[];

    const countsByKey = new Map<string, number>();
    for (const row of fxRows) {
      countsByKey.set(row.idempotency_key, (countsByKey.get(row.idempotency_key) ?? 0) + 1);
    }
    let missingSideEffects = 0;
    for (const k of expectedKeys) {
      if (!countsByKey.has(k)) missingSideEffects++;
    }
    let duplicateSideEffects = 0;
    for (const c of countsByKey.values()) {
      if (c > 1) duplicateSideEffects += c - 1;
    }

    // Event-history replay consistency: latest event_type per (step_execution_id) == step_executions.status
    const evRes = await db.query(
      `select distinct on (step_execution_id) step_execution_id, event_type
       from step_execution_events
       where run_id = any($1)
       order by step_execution_id, id desc`,
      [runIds],
    );
    const replayedOk =
      evRes.rows.length === steps.length &&
      evRes.rows.every((e: any) => e.event_type === "succeeded");

    const invariants: InvariantCheck[] = [
      {
        name: "all_40_workflows_completed",
        passed: workflowsRecovered === WORKFLOWS_PER_TRIAL,
        detail: `${workflowsRecovered}/${WORKFLOWS_PER_TRIAL} workflows reached completed`,
      },
      {
        name: "no_stranded_non_terminal_tasks",
        passed: nonTerminal.length === 0,
        detail: `${nonTerminal.length} non-terminal step rows remaining`,
      },
      {
        name: "no_impossible_or_failed_terminal_states",
        passed: impossibleTerminal.length === 0,
        detail: `${impossibleTerminal.length} non-succeeded step rows`,
      },
      {
        name: "side_effects_complete_and_unique",
        passed:
          missingSideEffects === 0 &&
          duplicateSideEffects === 0 &&
          fxRows.length === expectedKeys.size,
        detail: `expected=${expectedKeys.size}, actual=${fxRows.length}, missing=${missingSideEffects}, duplicate=${duplicateSideEffects}`,
      },
      {
        name: "event_replay_matches_final_state",
        passed: replayedOk,
        detail: `${evRes.rows.length}/${steps.length} replayed step histories end at succeeded`,
      },
      {
        name: "real_worker_crashes_and_reclaims_occurred",
        passed: failureTimeline.length === KILL_AT_EFFECTS.length && reclaimedTasks >= 1,
        detail: `kills=${failureTimeline.length}, reclaimed=${reclaimedTasks}, retries=${totalRetries}, deduped=${dedupedCollisions}`,
      },
      {
        name: "stale_worker_fencing_rejected_zombie",
        passed: staleWorkerFencing.passed,
        detail: `heartbeatRejected=${staleWorkerFencing.heartbeatRejected}, staleCompletionRejected=${staleWorkerFencing.staleCompletionRejected}`,
      },
    ];

    const invariantsPassed = invariants.every((inv) => inv.passed);
    const status = invariantsPassed ? "passed" : "failed";

    console.log(
      `  Trial ${trialNum} ${status.toUpperCase()}: ${workflowsRecovered}/${WORKFLOWS_PER_TRIAL} recovered | ` +
        `kills=${failureTimeline.length} reclaimed=${reclaimedTasks} retries=${totalRetries} deduped=${dedupedCollisions} ` +
        `effects=${fxRows.length}/${expectedKeys.size} wall=${recoveryDurationMs}ms`,
    );

    return {
      trial: trialNum,
      status,
      workflowsTotal: WORKFLOWS_PER_TRIAL,
      workflowsRecovered,
      workerCount: WORKERS_PER_TRIAL,
      workerCrashes: failureTimeline.length,
      reclaimedTasks,
      staleCompletionsRejected: staleWorkerFencing.staleCompletionRejected ? 1 : 0,
      totalRetries,
      dedupedCollisions,
      recoveryDurationMs,
      expectedSideEffects: expectedKeys.size,
      actualSideEffects: fxRows.length,
      missingSideEffects,
      duplicateSideEffects,
      invariantsPassed,
      invariants,
      staleWorkerFencing,
      failureTimeline,
    };
  } finally {
    stopSweeps();
    stopAll(workers);
    await db.end();
  }
}

async function main(): Promise<void> {
  const probeDb = newPool();
  const pgVer = String((await probeDb.query("select version() as v")).rows[0]?.v ?? "unknown");
  await probeDb.end();

  const trials: ChaosTrialResult[] = [];
  for (let t = 1; t <= TRIALS; t++) {
    trials.push(await runChaosTrial(t));
  }

  const report: ChaosBenchmarkReport = {
    suite: "latchline-chaos-40",
    timestamp: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      postgresVersion: pgVer,
      os: `${os.platform()} ${os.release()} (${os.arch()})`,
      cpus: os.cpus().length,
      killMechanism: KILL_MECHANISM,
    },
    config: {
      trials: TRIALS,
      workflowsPerTrial: WORKFLOWS_PER_TRIAL,
      fanOutPerWorkflow: FAN_OUT,
      workersPerTrial: WORKERS_PER_TRIAL,
      killsPerTrial: KILL_AT_EFFECTS.length,
      leaseSeconds: Number(WORKER_ENV.WORKER_LEASE_SECONDS),
      heartbeatMs: Number(WORKER_ENV.WORKER_HEARTBEAT_MS),
      sweepIntervalMs: 400,
    },
    summary: {
      allTrialsPassed: trials.every((t) => t.status === "passed"),
      totalWorkflows: trials.reduce((s, t) => s + t.workflowsTotal, 0),
      totalRecovered: trials.reduce((s, t) => s + t.workflowsRecovered, 0),
      totalWorkerCrashes: trials.reduce((s, t) => s + t.workerCrashes, 0),
      totalReclaimedTasks: trials.reduce((s, t) => s + t.reclaimedTasks, 0),
      totalStaleRejections: trials.reduce((s, t) => s + t.staleCompletionsRejected, 0),
      totalMissingSideEffects: trials.reduce((s, t) => s + t.missingSideEffects, 0),
      totalDuplicateSideEffects: trials.reduce((s, t) => s + t.duplicateSideEffects, 0),
    },
    trials,
  };

  const resultsDir = join(here, "results");
  mkdirSync(resultsDir, { recursive: true });
  const outPath = join(resultsDir, "chaos-40x3.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`\n[chaos] saved ${outPath} | allTrialsPassed=${report.summary.allTrialsPassed}`);

  if (!report.summary.allTrialsPassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
