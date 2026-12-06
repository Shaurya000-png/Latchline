// ============================================================================
// CHAOS, AGENT EDITION: kill an AI agent mid-thought. Twice.
//
// A 6-iteration agent runs on the worker pool. The supervisor SIGKILLs the
// worker mid-iteration; the lease expires; the row is requeued; a fresh
// worker claims it — and REHYDRATES: it reads the agent's own flight
// recorder (agent_traces) and resumes at the first incomplete iteration
// instead of starting over. Work done before each death is never repeated,
// because it was never in the process — it was in the database.
//
// Watch for the cyan "[agent] REHYDRATED" lines: that is a new process, in a
// new pid, picking up a dead agent's train of thought.
// ============================================================================
import "./tasks.js";
import { newPool } from "../src/db.js";
import { startRun } from "../src/engine.js";
import { getRun } from "../src/state.js";
import { startSweeps } from "../src/sweeps.js";
import { resetDatabase } from "../db/reset.js";
import { bold, cyan, dim, green, red } from "../src/paint.js";
import { renderRun, renderTraces } from "./render.js";
import { killWorker, sleep, spawnWorker, stopAll, type WorkerHandle } from "./supervisor.js";

const SCRIPT = [
  { tool: "list_documents", arg: "workspace", thinking_ms: 650 },
  { tool: "search_documents", arg: "termination clause", thinking_ms: 650 },
  { tool: "read_document", arg: "msa.pdf#term", thinking_ms: 650 },
  { tool: "read_document", arg: "msa.pdf#renewal", thinking_ms: 650 },
  { tool: "search_documents", arg: "notice period", thinking_ms: 650 },
  { tool: "evaluate_math", arg: "days_until_deadline", thinking_ms: 650 },
];
const EXPECTED_TRACES = SCRIPT.length * 3 + 1; // thought+tool_use+tool_result per iteration, +1 answer
const KILL_AT_TRACES = [2, 8]; // mid-iteration 0/1, then mid-iteration 2/3

const WORKER_ENV = {
  WORKER_LEASE_SECONDS: "4",
  WORKER_HEARTBEAT_MS: "1200",
  WORKER_POLL_MS: "150",
  WORKER_MAX_RETRIES: "6",
};

async function main(): Promise<void> {
  console.log(bold("\ndurable-workflow-engine — CHAOS, AGENT EDITION"));
  console.log(dim("An agent's memory is not in the process. Kill the process; keep the mind.\n"));

  await resetDatabase();
  const db = newPool();
  const stopSweeps = startSweeps(db, { maxRetries: 6, backoffSeconds: 1, inlineStaleSeconds: 8 }, 1000);
  const workers: WorkerHandle[] = [];
  let kills = 0;

  try {
    const runId = await startRun(db, "chaos agent", {
      steps: [
        { id: "research", type: "agent", goal: "Contract deadline analysis", script: SCRIPT },
      ],
    });
    console.log(`run ${dim(runId.slice(0, 8))}: one agent, ${SCRIPT.length} iterations, ${bold("2 scheduled murders")}\n`);

    workers.push(spawnWorker(WORKER_ENV));
    const killQueue = [...KILL_AT_TRACES];
    const deadline = Date.now() + 120_000;

    for (;;) {
      await sleep(200);
      const traces = await db.query(
        `select count(*)::int as n from agent_traces where run_id = $1`,
        [runId],
      );
      const n = Number(traces.rows[0]?.n ?? 0);

      if (killQueue.length && n >= killQueue[0]!) {
        killQueue.shift();
        const victim = workers[workers.length - 1]!;
        killWorker(victim, `${n} trace blocks written — the agent is mid-thought`);
        kills++;
        await sleep(400);
        workers.push(spawnWorker(WORKER_ENV));
      }

      const run = await getRun(db, runId);
      if (run && ["completed", "failed", "cancelled"].includes(run.status)) break;
      if (Date.now() > deadline) throw new Error("agent chaos did not settle within 120s");
    }

    // ---- The verdict --------------------------------------------------------
    const run = await getRun(db, runId);
    const agentRow = await db.query(
      `select output, metadata from step_executions
       where run_id = $1 and step_type = 'agent_run'
       order by attempt_number desc limit 1`,
      [runId],
    );
    const output = agentRow.rows[0]?.output as
      | { answer?: string; iterations?: number; rehydrations?: number; tool_executions?: number }
      | undefined;
    const traceCount = Number(
      (await db.query(`select count(*)::int as n from agent_traces where run_id = $1`, [runId]))
        .rows[0]?.n ?? 0,
    );
    const ledgerCount = Number(
      (await db.query(`select count(*)::int as n from agent_tool_ledger where run_id = $1`, [runId]))
        .rows[0]?.n ?? 0,
    );

    await renderRun(db, runId, "final state:");
    await renderTraces(db, runId, "research");

    const okStatus = run?.status === "completed";
    const okTraces = traceCount === EXPECTED_TRACES;
    const okLedger = ledgerCount === SCRIPT.length;
    const rehydrations = output?.rehydrations ?? 0;

    console.log(bold("\n  THE VERDICT"));
    console.log(`  workers killed mid-thought .... ${kills}`);
    console.log(`  rehydrations .................. ${rehydrations} ${dim("(new pid resumed a dead agent's context)")}`);
    console.log(`  trace blocks .................. ${okTraces ? green(`${traceCount}/${EXPECTED_TRACES} — no duplicates, no gaps`) : red(`${traceCount}/${EXPECTED_TRACES}`)}`);
    console.log(
      `  tool executions ............... ${okLedger ? green(`${ledgerCount}/${SCRIPT.length} — completed work never repeated`) : red(`${ledgerCount}/${SCRIPT.length} — work was REPEATED`)}`,
    );
    console.log(`  run status .................... ${okStatus ? green(run!.status) : red(String(run?.status))}`);
    console.log(`  final answer .................. ${dim(String(output?.answer ?? "").slice(0, 80))}`);

    if (!okStatus || !okTraces || !okLedger || (kills > 0 && rehydrations === 0)) {
      console.log(red(bold("\nAGENT CHAOS FAILED — durability did not hold.")));
      process.exitCode = 1;
    } else {
      console.log(cyan(bold("\nThe agent died twice and never lost its train of thought.")));
      console.log(dim("Iteration work is never repeated: it was in agent_traces, not in RAM.\n"));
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
