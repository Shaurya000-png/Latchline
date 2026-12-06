// ============================================================================
// The guided tour: five scenarios, one engine.
//   1. fan-out across a worker pool          (parallelism + fan-in)
//   2. transient failure -> same-row retry   (queue retry + backoff)
//   3. human approval gate                   (park with no process waiting)
//   4. run-level retry                       (append-only attempt rows)
//   5. an AI agent as a step type            (the harness thesis)
// Run `npm run chaos` afterwards to see the same machinery under fire.
// ============================================================================
import "./tasks.js";
import { newPool } from "../src/db.js";
import { startRun } from "../src/engine.js";
import { resumeApproval, retryRun } from "../src/resume.js";
import { startSweeps } from "../src/sweeps.js";
import { resetDatabase } from "../db/reset.js";
import { bold, cyan, dim, green } from "../src/paint.js";
import { renderRun, renderTraces } from "./render.js";
import { spawnWorker, stopAll, sleep, type WorkerHandle } from "./supervisor.js";
import { waitForRun } from "./wait.js";

const WORKER_ENV = {
  WORKER_LEASE_SECONDS: "15",
  WORKER_HEARTBEAT_MS: "4000",
  WORKER_POLL_MS: "150",
  WORKER_BACKOFF_BASE_MS: "500",
  WORKER_MAX_RETRIES: "3",
};

async function main(): Promise<void> {
  console.log(bold("\ndurable-workflow-engine — demo"));
  console.log(dim("Postgres is the only state store. Everything below is rows.\n"));

  await resetDatabase();
  const db = newPool();
  const workers: WorkerHandle[] = [spawnWorker(WORKER_ENV)];
  const stopSweeps = startSweeps(db, { maxRetries: 3, backoffSeconds: 1, inlineStaleSeconds: 20 }, 1500);

  try {
    // ---- 1. fan-out ---------------------------------------------------------
    console.log(cyan(bold("\n[1/5] Fan-out: 6 items across the worker pool")));
    const run1 = await startRun(db, "fan-out pipeline", {
      steps: [
        { id: "prepare", type: "task", task: "make_items", input: { count: 6 } },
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
    await waitForRun(db, run1);
    await renderRun(db, run1, "fan-out result:");

    // ---- 2. transient failure -> queue retry --------------------------------
    console.log(cyan(bold("\n[2/5] Transient failures: same row, retries+1, backoff")));
    const run2 = await startRun(db, "flaky fan-out", {
      steps: [
        { id: "prepare", type: "task", task: "make_items", input: { count: 2 } },
        {
          id: "crunch", type: "for_each", depends_on: ["prepare"],
          items: "{{steps.prepare.output.items}}", item_task: "flaky_item",
        },
      ],
    });
    await waitForRun(db, run2, 90_000);
    await renderRun(db, run2, "each child failed once, was requeued with backoff, then succeeded:");

    // ---- 3. approval --------------------------------------------------------
    console.log(cyan(bold("\n[3/5] Approval gate: the run parks; NO process is waiting")));
    const run3 = await startRun(db, "approval flow", {
      steps: [
        { id: "draft", type: "task", task: "make_items", input: { count: 1 } },
        { id: "gate", type: "approval", depends_on: ["draft"] },
        { id: "publish", type: "task", task: "finish", depends_on: ["gate"] },
      ],
    });
    const parked = await waitForRun(db, run3);
    console.log(`  run parked at: ${bold(parked)} ${dim("(could stay here for days; it is just a row)")}`);
    await sleep(600);
    console.log("  a human clicks approve...");
    await resumeApproval(db, run3, "gate", true);
    await waitForRun(db, run3);
    await renderRun(db, run3, "approved and completed:");

    // ---- 4. run-level retry -------------------------------------------------
    console.log(cyan(bold("\n[4/5] Run-level retry: a NEW attempt row; the old one stays as audit")));
    const run4 = await startRun(db, "fragile then retried", {
      steps: [
        { id: "fragile", type: "task", task: "fragile_step" },
        { id: "after", type: "task", task: "finish", depends_on: ["fragile"] },
      ],
    });
    await waitForRun(db, run4);
    await renderRun(db, run4, "first attempt failed the run:");
    console.log("\n  retrying from 'fragile'...");
    await retryRun(db, run4, "fragile");
    await waitForRun(db, run4);
    await renderRun(db, run4, "after retry — note BOTH attempt rows for each reset step:");

    // ---- 5. the agent -------------------------------------------------------
    console.log(cyan(bold("\n[5/5] An AI agent is just a step type")));
    const run5 = await startRun(db, "agent research", {
      steps: [
        {
          id: "research", type: "agent", goal: "Summarize the vendor contract",
          script: [
            { tool: "search_documents", arg: "vendor contract", thinking_ms: 300 },
            { tool: "read_document", arg: "contract.pdf#section-3", thinking_ms: 300 },
            { tool: "read_document", arg: "contract.pdf#liability", thinking_ms: 300 },
            { tool: "evaluate_math", arg: "cap = 2 * annual_fee", thinking_ms: 300 },
          ],
        },
        {
          id: "file_report", type: "task", task: "finish", depends_on: ["research"],
          input: { answer: "{{steps.research.output.answer}}" },
        },
      ],
    });
    await waitForRun(db, run5, 90_000);
    await renderRun(db, run5, "the agent ran ON THE WORKER, under a lease, like any other job:");
    await renderTraces(db, run5, "research");

    console.log(green(bold("\nAll five scenarios completed.")));
    console.log(`Now break it on purpose: ${bold("npm run chaos")} and ${bold("npm run chaos:agent")}\n`);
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
