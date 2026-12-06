// ============================================================================
// CHAOS: kill the workers, keep the work.
//
// A 24-item fan-out runs while the supervisor SIGKILLs the worker pool — mid
// lease, mid job, no warning — four times. Every kill strands claimed rows;
// the lease expires; the reclaim sweep requeues them; a fresh worker picks
// them up and re-executes. Idempotency keys make the re-execution land
// exactly once at the effect boundary.
//
// The run completes. The side_effects table holds EXACTLY 24 rows. That
// assertion — not the prose — is the argument of this repository.
// ============================================================================
import "./tasks.js";
import { newPool } from "../src/db.js";
import { startRun } from "../src/engine.js";
import { getRun, getStepRows } from "../src/state.js";
import { startSweeps } from "../src/sweeps.js";
import { resetDatabase } from "../db/reset.js";
import { bold, cyan, dim, green, red, yellow } from "../src/paint.js";
import { countSideEffects, renderRun } from "./render.js";
import { killWorker, sleep, spawnWorker, stopAll, type WorkerHandle } from "./supervisor.js";

const ITEMS = 24;
const KILL_AT_EFFECTS = [3, 9, 15, 21]; // kill the pool as progress crosses each mark

const WORKER_ENV = {
  WORKER_LEASE_SECONDS: "5",
  WORKER_HEARTBEAT_MS: "1500",
  WORKER_POLL_MS: "150",
  WORKER_BATCH_SIZE: "2",
  WORKER_BACKOFF_BASE_MS: "500",
  WORKER_MAX_RETRIES: "6",
};

async function main(): Promise<void> {
  console.log(bold("\ndurable-workflow-engine — CHAOS"));
  console.log(dim("Workers are cannon fodder. The database is the truth.\n"));

  await resetDatabase();
  const db = newPool();

  let reclaims = 0;
  const stopSweeps = startSweeps(
    db,
    { maxRetries: 6, backoffSeconds: 1, inlineStaleSeconds: 8 },
    1000,
    (requeued, deadLettered) => {
      reclaims += requeued;
      console.log(
        yellow(
          `[reclaim] ${requeued} expired lease(s) requeued` +
            (deadLettered ? red(` (${deadLettered} dead-lettered)`) : "") +
            dim("  <- a dead worker's rows, recovered by timestamp"),
        ),
      );
    },
  );

  const workers: WorkerHandle[] = [];
  const startedAt = Date.now();
  let kills = 0;

  try {
    const runId = await startRun(db, "chaos fan-out", {
      steps: [
        { id: "prepare", type: "task", task: "make_items", input: { count: ITEMS } },
        {
          id: "crunch", type: "for_each", depends_on: ["prepare"],
          items: "{{steps.prepare.output.items}}", item_task: "process_item",
        },
        {
          id: "summarize", type: "task", task: "summarize", depends_on: ["crunch"],
          input: { results: "{{steps.crunch.output}}" },
        },
      ],
    });
    console.log(`run ${dim(runId.slice(0, 8))}: prepare -> crunch(${ITEMS} items) -> summarize\n`);

    workers.push(spawnWorker(WORKER_ENV));

    const killQueue = [...KILL_AT_EFFECTS];
    const deadline = Date.now() + 180_000;

    for (;;) {
      await sleep(250);
      const run = await getRun(db, runId);
      const effects = await countSideEffects(db, runId);

      if (killQueue.length && effects >= killQueue[0]!) {
        killQueue.shift();
        const victim = workers[workers.length - 1]!;
        killWorker(victim, `${effects}/${ITEMS} effects recorded — jobs are mid-flight RIGHT NOW`);
        kills++;
        await sleep(400); // let the corpse cool before hiring a replacement
        workers.push(spawnWorker(WORKER_ENV));
      }

      if (run && ["completed", "failed", "cancelled"].includes(run.status)) break;
      if (Date.now() > deadline) throw new Error("chaos run did not settle within 180s");
    }

    // ---- The verdict --------------------------------------------------------
    const run = await getRun(db, runId);
    const effects = await countSideEffects(db, runId);
    const rows = await getStepRows(db, runId);
    const iterationChildren = rows.filter((r) => r.step_type === "for_each_iteration");
    const rowsRetried = iterationChildren.filter((r) => r.retries > 0).length;
    const deduped = iterationChildren.filter(
      (r) =>
        r.status === "succeeded" &&
        (r.output as { effect_inserted?: boolean } | null)?.effect_inserted === false,
    ).length;
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);

    await renderRun(db, runId, "final state (every row, straight from Postgres):");

    const okStatus = run?.status === "completed";
    const okEffects = effects === ITEMS;

    console.log(bold("\n  THE VERDICT"));
    console.log(`  workers killed (SIGKILL) ...... ${kills}`);
    console.log(`  leases reclaimed .............. ${reclaims}`);
    console.log(`  jobs that survived a death .... ${rowsRetried} (retries > 0)`);
    console.log(
      `  re-executions deduped ......... ${deduped} ` +
        dim("(idempotency-key collisions — exactly-once actually firing)"),
    );
    console.log(`  run status .................... ${okStatus ? green(run!.status) : red(String(run?.status))}`);
    console.log(
      `  side effects .................. ${okEffects ? green(`${effects}/${ITEMS} — exactly once`) : red(`${effects}/${ITEMS}`)}`,
    );
    console.log(`  wall clock .................... ${seconds}s`);

    if (!okStatus || !okEffects) {
      console.log(red(bold("\nCHAOS FAILED — the guarantees did not hold.")));
      process.exitCode = 1;
    } else {
      console.log(cyan(bold("\nThe database never lost a thing.")));
      console.log(dim("Verify yourself: SELECT count(*) FROM side_effects;  -- 24\n"));
    }
  } finally {
    stopSweeps();
    stopAll(workers);
    await db.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
