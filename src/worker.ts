// ============================================================================
// The worker — a durable queue consumer in ~150 lines.
//
// Everything that makes this safe lives in the DATABASE, not here:
//   * the claim is an atomic SKIP LOCKED flip (claim_jobs);
//   * ownership is a time-boxed lease, renewed by heartbeat;
//   * every write is guarded on (claimed_by = me AND status = expected).
//
// Consequence: this process is CANNON FODDER. SIGKILL it whenever you like.
// A dead worker's rows sit until their lease expires, the reclaim sweep
// requeues them, and another worker re-executes — with idempotency keys
// making re-execution safe at the effect boundary. The chaos demo does
// exactly this, repeatedly, on purpose.
// ============================================================================
import { randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import { runAgentSim } from "./agent-sim.js";
import { runContinuation } from "./continuation.js";
import { getTask, makeTaskContext } from "./task-registry.js";
import type { StepExecutionRow } from "./types.js";
import { dim, yellow } from "./paint.js";

export interface WorkerConfig {
  workerId: string;
  batchSize: number;
  leaseSeconds: number;
  heartbeatMs: number;
  pollMs: number;
  maxRetries: number;
  backoffBaseMs: number;
}

function parsePositiveIntEnv(
  name: string,
  fallback: number,
  min = 1,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const val = Number(raw);
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return val;
}

export function workerConfigFromEnv(): WorkerConfig {
  return {
    workerId: process.env.WORKER_ID ?? `worker-${process.pid}-${randomUUID().slice(0, 4)}`,
    batchSize: parsePositiveIntEnv("WORKER_BATCH_SIZE", 8, 1, 100),
    leaseSeconds: parsePositiveIntEnv("WORKER_LEASE_SECONDS", 60, 1, 3600),
    heartbeatMs: parsePositiveIntEnv("WORKER_HEARTBEAT_MS", 15_000, 100, 600_000),
    pollMs: parsePositiveIntEnv("WORKER_POLL_MS", 250, 10, 60_000),
    maxRetries: parsePositiveIntEnv("WORKER_MAX_RETRIES", 3, 0, 100),
    backoffBaseMs: parsePositiveIntEnv("WORKER_BACKOFF_BASE_MS", 1_000, 10, 300_000),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll -> claim -> execute, forever (or once, for tests). */
export async function runWorkerLoop(
  db: Db,
  cfg: WorkerConfig,
  opts: { once?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  while (!opts.signal?.aborted) {
    try {
      const claimed = await db.query(`select * from claim_jobs($1, $2, $3)`, [
        cfg.workerId,
        cfg.batchSize,
        cfg.leaseSeconds,
      ]);
      const jobs = claimed.rows as StepExecutionRow[];

      if (jobs.length === 0) {
        if (opts.once || opts.signal?.aborted) return;
        await sleep(cfg.pollMs);
        continue;
      }
      // Track how many jobs in this batch share each (run_id, step_id) so only
      // the LAST finishing job for that step triggers runContinuation immediately.
      const remainingInBatch = new Map<string, number>();
      for (const job of jobs) {
        const key = `${job.run_id}:${job.step_id}`;
        remainingInBatch.set(key, (remainingInBatch.get(key) ?? 0) + 1);
      }

      await Promise.all(
        jobs.map(async (job) => {
          const poke = await processJob(db, cfg, job);
          const key = `${job.run_id}:${job.step_id}`;
          const left = (remainingInBatch.get(key) ?? 1) - 1;
          remainingInBatch.set(key, left);
          if (poke && left === 0) {
            try {
              await runContinuation(db, poke.runId, poke.stepId);
            } catch (err) {
              console.log(
                dim(`[${cfg.workerId}] continuation poke failed (sweep will recover): ${err}`),
              );
            }
          }
        }),
      );
      if (opts.once) return;
    } catch (err) {
      // A transient claim/connection error must not kill the worker — any
      // half-processed row is protected by its lease, and the loop is the
      // recovery. (In once-mode, tests want the throw.)
      if (opts.once) throw err;
      console.log(yellow(`[${cfg.workerId}] loop error (retrying): ${err}`));
      await sleep(Math.max(cfg.pollMs, 500));
    }
  }
}

export async function processJob(
  db: Db,
  cfg: WorkerConfig,
  job: StepExecutionRow,
): Promise<{ runId: string; stepId: string } | null> {
  // Atomic pre-handler authorization: lock workflow_runs FOR SHARE and our
  // step_executions row FOR UPDATE (matching global lock order: workflow_runs
  // -> step_executions), verify both remain active, and synchronously invoke
  // the handler before releasing the short transaction. Never await the
  // handler's async body inside the transaction.
  let executionPromise: Promise<unknown>;
  let syncError: unknown = null;
  let hasSyncError = false;

  const authClient = await db.connect();
  try {
    await authClient.query("begin");

    const runRes = await authClient.query(
      `select status from workflow_runs where id = $1 for share`,
      [job.run_id],
    );
    const runStatus = runRes.rows[0]?.status as string | undefined;
    if (!runStatus || runStatus === "completed" || runStatus === "failed" || runStatus === "cancelled") {
      await authClient.query("rollback");
      return null;
    }

    if (job.status === "claimed") {
      const started = await authClient.query(
        `update step_executions set status = 'running', updated_at = now()
         where id = $1 and claimed_by = $2 and status = 'claimed'
         returning id`,
        [job.id, cfg.workerId],
      );
      if (!started.rowCount) {
        await authClient.query("rollback");
        return null;
      }
    } else {
      const active = await authClient.query(
        `select 1
           from step_executions
          where id = $1 and claimed_by = $2 and status = 'running'
          for update`,
        [job.id, cfg.workerId],
      );
      if (!active.rowCount) {
        await authClient.query("rollback");
        return null;
      }
    }

    try {
      if (job.step_type === "agent_run") {
        executionPromise = runAgentSim(db, job);
      } else {
        const input = job.input as { item: unknown; item_task: string };
        const fn = getTask(input.item_task);
        executionPromise = Promise.resolve(fn(input.item, makeTaskContext(db, job)));
      }
      // Attach a no-op rejection handler before awaiting COMMIT so an async
      // handler that rejects immediately does not trigger unhandledRejection
      // before `await executionPromise` runs outside the auth transaction.
      executionPromise.catch(() => {});
    } catch (err) {
      hasSyncError = true;
      syncError = err;
      executionPromise = Promise.resolve();
    }

    await authClient.query("commit");
  } catch (err) {
    await authClient.query("rollback").catch(() => {});
    throw err;
  } finally {
    authClient.release();
  }

  // Heartbeat: renew the lease well before it expires — but ONLY for rows we
  // still own. If a reclaim took the row from us, this UPDATE matches zero
  // rows and the zombie's heartbeat correctly stops mattering instead of
  // fighting the new owner.
  const heartbeat = setInterval(() => {
    db.query(
      `update step_executions
       set lease_expires_at = now() + make_interval(secs => $3), updated_at = now()
       where id = $1 and claimed_by = $2 and status in ('claimed','running')`,
      [job.id, cfg.workerId, cfg.leaseSeconds],
    ).catch(() => {});
  }, cfg.heartbeatMs);

  let wroteTerminal = false;
  try {
    if (hasSyncError) {
      throw syncError;
    }
    const output = await executionPromise;

    const wrote = await db.query(
      `update step_executions
       set status = 'succeeded', output = $3, claimed_by = null,
           lease_expires_at = null, updated_at = now()
       where id = $1 and claimed_by = $2 and status = 'running'`,
      [job.id, cfg.workerId, JSON.stringify(output ?? null)],
    );
    wroteTerminal = (wrote.rowCount ?? 0) > 0;
    if (!wroteTerminal) {
      // Reclaimed or cancelled mid-run. The work may have happened twice —
      // that is WHY effects go through idempotency keys. Discard quietly.
      console.log(dim(`[${cfg.workerId}] row ${job.id} no longer ours; result discarded`));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (job.retries < cfg.maxRetries) {
      // Transient failure: requeue with exponential backoff. Same row, retries+1
      // — queue-level retry reuses the row; only RUN-level retry writes new
      // attempt rows. One retry layer per row, never both.
      const backoffMs = cfg.backoffBaseMs * 2 ** job.retries;
      await db.query(
        `update step_executions
         set status = 'queued', retries = retries + 1, error = $3,
             available_after = now() + make_interval(secs => $4),
             claimed_by = null, lease_expires_at = null, updated_at = now()
         where id = $1 and claimed_by = $2 and status in ('claimed','running')`,
        [job.id, cfg.workerId, message.slice(0, 2000), backoffMs / 1000],
      );
      console.log(yellow(`[${cfg.workerId}] job ${job.id} failed (${message}); requeued (retry ${job.retries + 1})`));
    } else {
      const wrote = await db.query(
        `update step_executions
         set status = 'dead_letter', error = $3, claimed_by = null,
             lease_expires_at = null, updated_at = now()
         where id = $1 and claimed_by = $2 and status in ('claimed','running')`,
        [job.id, cfg.workerId, message.slice(0, 2000)],
      );
      wroteTerminal = (wrote.rowCount ?? 0) > 0;
    }
  } finally {
    clearInterval(heartbeat);
  }

  if (wroteTerminal) {
    return { runId: job.run_id, stepId: job.step_id };
  }
  return null;
}
