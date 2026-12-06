// ============================================================================
// The cron fabric — the timers that make fire-and-forget safe.
//
// Every hop in this engine has a fast path that is ALLOWED TO FAIL, because
// one of these sweeps will notice and repair it:
//
//   reclaimSweep    a worker died           -> its lease expires -> requeue
//   finalizerSweep  a continuation was lost -> ripe fan-ins fire; stalled
//                                              runs re-advance from state
//
// Together they make the system eventually consistent even if EVERY
// in-process poke is dropped. Production version: pg_cron, so the timers
// live inside the database too and survive application deploys.
// ============================================================================
import type { Db } from "./db.js";
import { advance } from "./engine.js";
import { runContinuation } from "./continuation.js";

export interface SweepConfig {
  maxRetries: number;
  backoffSeconds: number;
  inlineStaleSeconds: number;
}

export function sweepConfigFromEnv(): SweepConfig {
  return {
    maxRetries: Number(process.env.WORKER_MAX_RETRIES ?? 3),
    backoffSeconds: Number(process.env.SWEEP_BACKOFF_SECONDS ?? 2),
    inlineStaleSeconds: Number(process.env.SWEEP_INLINE_STALE_SECONDS ?? 30),
  };
}

export async function reclaimSweep(
  db: Db,
  cfg: SweepConfig,
): Promise<{ requeued: number; deadLettered: number }> {
  const res = await db.query(`select * from reclaim_expired($1, $2, $3)`, [
    cfg.maxRetries,
    cfg.backoffSeconds,
    cfg.inlineStaleSeconds,
  ]);
  const row = res.rows[0] ?? {};
  return {
    requeued: Number(row.requeued_count ?? 0),
    deadLettered: Number(row.dead_lettered_count ?? 0),
  };
}

/**
 * Find runs that should be moving but aren't, and push them.
 *
 *   1. Any parked parent whose children are ALL terminal gets its fan-in
 *      driven (the lost-continuation case).
 *   2. Any active run with NO row currently owned by a live process gets a
 *      re-advance (the dead-orchestrator case: reclaim already requeued the
 *      stale inline row; this picks it back up).
 *
 * Over-calling is safe by construction — continuation and advance are both
 * idempotent, guarded, re-entrant. The sweep can fire at any frequency
 * without corrupting anything; frequency only changes recovery LATENCY.
 */
export async function finalizerSweep(db: Db): Promise<number> {
  let acted = 0;

  // 1. Set-based query for ripe fan-ins (lost continuation pokes).
  const ripeParents = await db.query(
    `select p.run_id, p.step_id
     from step_executions p
     join workflow_runs wr on wr.id = p.run_id
     where wr.status in ('running','continuing')
       and p.status = 'awaiting_children'
       and not exists (
         select 1 from step_executions c
         where c.run_id = p.run_id
           and c.step_id = p.step_id
           and c.attempt_number = p.attempt_number
           and c.step_type in ('for_each_iteration','agent_run')
           and c.status not in ('succeeded','failed','skipped','cancelled','dead_letter')
       )
     order by p.created_at`,
  );

  for (const row of ripeParents.rows as { run_id: string; step_id: string }[]) {
    await runContinuation(db, row.run_id, row.step_id);
    acted++;
  }

  // 2. Set-based query for stalled active runs with no owned or queued worker rows
  //    (grace period avoids racing an in-progress startRun/resumeApproval).
  const stalledRuns = await db.query(
    `select wr.id
     from workflow_runs wr
     where wr.status in ('running','continuing')
       and wr.updated_at < now() - interval '2 seconds'
       and not exists (
         select 1 from step_executions se
         where se.run_id = wr.id
           and (
             se.status in ('claimed','running','awaiting_children')
             or (se.status = 'queued' and se.step_type in ('for_each_iteration','agent_run'))
           )
       )
     order by wr.created_at`,
  );

  for (const { id: runId } of stalledRuns.rows as { id: string }[]) {
    await advance(db, runId);
    acted++;
  }

  return acted;
}

/** Run both sweeps on an interval; returns a stop function. */
export function startSweeps(
  db: Db,
  cfg: SweepConfig,
  intervalMs: number,
  onReclaim?: (requeued: number, deadLettered: number) => void,
): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; // never overlap sweep ticks
    running = true;
    try {
      const { requeued, deadLettered } = await reclaimSweep(db, cfg);
      if ((requeued > 0 || deadLettered > 0) && onReclaim) onReclaim(requeued, deadLettered);
      await finalizerSweep(db);
    } catch {
      // A failed sweep tick is fine — the next tick repairs. That is the point.
    } finally {
      running = false;
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
