import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

function argVal(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1]! : fallback;
}

const label = argVal("--label", "current");
const targetDir = resolve(argVal("--target", repoRoot));
const workflowsPerTrial = Number(argVal("--workflows", "500"));
const fanOutItems = Number(argVal("--fanout", "4"));
const measuredTrials = Number(argVal("--trials", "5"));
const warmupTrials = Number(argVal("--warmup", "1"));
const workerCount = Number(argVal("--workers", "4"));
const batchSize = Number(argVal("--batch", "8"));
const submitConcurrency = Number(argVal("--submit-concurrency", "16"));
const pollMs = Number(argVal("--poll-ms", "20"));
const sweepMs = Number(argVal("--sweep-ms", "250"));
const poolMax = Number(argVal("--pool-max", "5"));

// Ensure Latchline's newPool() uses the exact same pool size as baseline (5).
process.env.PG_POOL_MAX = String(poolMax);

const mod = async <T = any>(relPath: string): Promise<T> =>
  import(pathToFileURL(join(targetDir, relPath)).href) as Promise<T>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

interface TrialResult {
  trial: number;
  warmup: boolean;
  completedWorkflows: number;
  failedWorkflows: number;
  wallClockMs: number;
  workflowsPerSec: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalTaskAttempts: number;
  totalRetries: number;
  totalSideEffects: number;
}

async function main(): Promise<void> {
  const { newPool } = await mod("src/db.ts");
  const { startRun } = await mod("src/engine.ts");
  const { startSweeps } = await mod("src/sweeps.ts");
  const { registerTask } = await mod("src/task-registry.ts");
  const { runWorkerLoop } = await mod("src/worker.ts");
  const { resetDatabase } = await mod("db/reset.ts");

  // Register zero-artificial-delay benchmark tasks exercising real DB & effect paths.
  registerTask("bench_make_items", async (input: unknown) => {
    const { count } = input as { count: number };
    return {
      items: Array.from({ length: count }, (_, i) => ({ id: i, payload: `item-${i}` })),
    };
  });
  registerTask("bench_process_item", async (input: unknown, ctx: any) => {
    const item = input as { id: number; payload: string };
    const inserted = await ctx.effect({ id: item.id, attempt: ctx.attemptNumber });
    return { id: item.id, effect_inserted: inserted };
  });
  registerTask("bench_summarize", async (input: unknown) => {
    const { results } = input as { results: { total: number; succeeded: number; failed: number } };
    return { summary: `${results.succeeded}/${results.total}` };
  });

  const plan = {
    steps: [
      { id: "prepare", type: "task", task: "bench_make_items", input: { count: fanOutItems } },
      {
        id: "crunch",
        type: "for_each",
        depends_on: ["prepare"],
        items: "{{steps.prepare.output.items}}",
        item_task: "bench_process_item",
      },
      {
        id: "summarize",
        type: "task",
        task: "bench_summarize",
        depends_on: ["crunch"],
        input: { results: "{{steps.crunch.output}}" },
      },
    ],
  };

  let gitSha = "uncommitted";
  try {
    gitSha = execSync("git rev-parse HEAD", { cwd: targetDir, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    gitSha = "uncommitted";
  }

  const pkg = JSON.parse(readFileSync(join(targetDir, "package.json"), "utf8")) as {
    devDependencies?: Record<string, string>;
  };

  const probeDb = newPool();
  const pgVerRes = await probeDb.query("select version() as v");
  const pgVersion = String(pgVerRes.rows[0]?.v ?? "unknown");
  await probeDb.end();

  const totalTrials = warmupTrials + measuredTrials;
  const allTrials: TrialResult[] = [];

  console.log(
    `\n[bench] label=${label} sha=${gitSha.slice(0, 8)} workflows=${workflowsPerTrial} fanout=${fanOutItems} workers=${workerCount} batch=${batchSize} poolMax=${poolMax}`,
  );

  for (let t = 0; t < totalTrials; t++) {
    const isWarmup = t < warmupTrials;
    await resetDatabase();

    const db = newPool();
    const workerDbs = Array.from({ length: workerCount }, () => newPool());
    let stopWorkers = false;

    const stopSweeps = startSweeps(
      db,
      { maxRetries: 3, backoffSeconds: 1, inlineStaleSeconds: 30 },
      sweepMs,
    );

    const workerLoops = workerDbs.map((wdb, idx) =>
      (async () => {
        const cfg = {
          workerId: `bench-w${idx + 1}`,
          batchSize,
          leaseSeconds: 30,
          heartbeatMs: 10_000,
          pollMs,
          maxRetries: 3,
          backoffBaseMs: 500,
        };
        let lastClaimCount = 0;
        const wrappedDb = {
          query: async (sql: string, params?: unknown[]) => {
            const res = await wdb.query(sql, params);
            if (typeof sql === "string" && sql.includes("claim_jobs")) {
              lastClaimCount = res.rows.length;
            }
            return res;
          },
        } as unknown as typeof wdb;
        while (!stopWorkers) {
          lastClaimCount = 0;
          await runWorkerLoop(wrappedDb, cfg, { once: true });
          // Match production runWorkerLoop semantics: only sleep when queue is empty.
          if (!stopWorkers && lastClaimCount === 0) await sleep(pollMs);
        }
      })(),
    );

    const startMs = performance.now();
    const latencies: number[] = [];

    // Submit workflows with bounded concurrency
    let nextIdx = 0;
    const submitters = Array.from({ length: submitConcurrency }, async () => {
      while (nextIdx < workflowsPerTrial) {
        const i = nextIdx++;
        const wfStart = performance.now();
        await startRun(db, `bench-${t}-${i}`, plan);
        // Note: startRun returns after level 0 + parking; actual completion latency
        // is computed from Postgres (completed_at - created_at) below.
        void wfStart;
      }
    });
    await Promise.all(submitters);

    // Wait until all workflows reach a terminal state
    for (;;) {
      const counts = await db.query(
        `select
           count(*) filter (where status = 'completed')::int as completed,
           count(*) filter (where status in ('failed','cancelled'))::int as failed
         from workflow_runs`,
      );
      const completed = Number(counts.rows[0]?.completed ?? 0);
      const failed = Number(counts.rows[0]?.failed ?? 0);
      if (completed + failed >= workflowsPerTrial) break;
      await sleep(25);
    }

    const wallClockMs = performance.now() - startMs;

    stopSweeps();
    stopWorkers = true;
    await Promise.all(workerLoops);

    const latRes = await db.query(
      `select extract(epoch from (completed_at - created_at)) * 1000.0 as ms
       from workflow_runs
       where status = 'completed' and completed_at is not null`,
    );
    for (const r of latRes.rows as { ms: number }[]) {
      latencies.push(Number(r.ms));
    }
    latencies.sort((a, b) => a - b);

    const statsRes = await db.query(
      `select
         (select count(*) filter (where status = 'completed')::int from workflow_runs) as completed,
         (select count(*) filter (where status in ('failed','cancelled'))::int from workflow_runs) as failed,
         (select count(*)::int from step_executions) as attempts,
         (select coalesce(sum(retries), 0)::int from step_executions) as retries,
         (select count(*)::int from side_effects) as effects`,
    );
    const s = statsRes.rows[0]!;
    const completedWorkflows = Number(s.completed);
    const failedWorkflows = Number(s.failed);
    const workflowsPerSec = completedWorkflows / (wallClockMs / 1000);

    const trialResult: TrialResult = {
      trial: t + 1,
      warmup: isWarmup,
      completedWorkflows,
      failedWorkflows,
      wallClockMs: Number(wallClockMs.toFixed(2)),
      workflowsPerSec: Number(workflowsPerSec.toFixed(2)),
      p50LatencyMs: Number(percentile(latencies, 50).toFixed(2)),
      p95LatencyMs: Number(percentile(latencies, 95).toFixed(2)),
      totalTaskAttempts: Number(s.attempts),
      totalRetries: Number(s.retries),
      totalSideEffects: Number(s.effects),
    };
    allTrials.push(trialResult);
    console.log(
      `  trial ${t + 1}${isWarmup ? " (warmup)" : ""}: ${trialResult.workflowsPerSec} wf/s | ` +
        `p50=${trialResult.p50LatencyMs}ms p95=${trialResult.p95LatencyMs}ms | ` +
        `ok=${completedWorkflows} fail=${failedWorkflows} wall=${trialResult.wallClockMs}ms`,
    );

    await Promise.all([db.end(), ...workerDbs.map((w) => w.end())]);
  }

  const measured = allTrials.filter((t) => !t.warmup);
  const medianThroughput = Number(median(measured.map((t) => t.workflowsPerSec)).toFixed(2));
  const medianP50 = Number(median(measured.map((t) => t.p50LatencyMs)).toFixed(2));
  const medianP95 = Number(median(measured.map((t) => t.p95LatencyMs)).toFixed(2));

  const report = {
    label,
    gitSha,
    timestamp: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      typescriptVersion: pkg.devDependencies?.typescript ?? "unknown",
      postgresVersion: pgVersion,
      os: `${os.platform()} ${os.release()} (${os.arch()})`,
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
    },
    config: {
      workflowsPerTrial,
      fanOutItems,
      warmupTrials,
      measuredTrials,
      workerCount,
      workerBatchSize: batchSize,
      submitConcurrency,
      pollMs,
      sweepMs,
      poolMax,
    },
    summary: {
      medianWorkflowsPerSec: medianThroughput,
      medianP50LatencyMs: medianP50,
      medianP95LatencyMs: medianP95,
    },
    trials: allTrials,
  };

  const resultsDir = join(here, "results");
  mkdirSync(resultsDir, { recursive: true });
  const outPath = join(resultsDir, `${label}.json`);
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`[bench] saved ${outPath} | median=${medianThroughput} wf/s`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
