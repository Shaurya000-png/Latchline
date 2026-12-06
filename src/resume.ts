// ============================================================================
// The human-driven re-entry paths: approval, run-level retry, cancel.
// All of them funnel back into advance() — nothing bypasses the run state
// machine, no path mutates the DAG walk directly.
// ============================================================================
import type { Db } from "./db.js";
import { advance } from "./engine.js";
import {
  finalizeStepRow,
  getMaxAttempt,
  getRun,
  updateRunState,
} from "./state.js";
import type { StepExecutionRow } from "./types.js";

/**
 * Approve or reject a step parked at awaiting_approval. The decision is
 * mirrored into the STEP row (one logical gate = one row, transitioning
 * running -> awaiting_approval -> succeeded/failed), then the run resumes.
 */
export async function resumeApproval(
  db: Db,
  runId: string,
  stepId: string,
  approved: boolean,
  ownerId?: string,
): Promise<void> {
  if (ownerId !== undefined) {
    const run = await getRun(db, runId, ownerId);
    if (!run) throw new Error(`no such run: ${runId}`);
  }
  const res = await db.query(
    `select * from step_executions
     where run_id = $1 and step_id = $2 and status = 'awaiting_approval'
     order by attempt_number desc limit 1`,
    [runId, stepId],
  );
  const row = res.rows[0] as StepExecutionRow | undefined;
  if (!row) throw new Error(`no step awaiting approval: ${stepId}`);

  const wrote = approved
    ? await finalizeStepRow(db, row.id, "succeeded", { output: { approved: true } }, ["awaiting_approval"])
    : await finalizeStepRow(db, row.id, "failed", { error: "rejected by approver" }, ["awaiting_approval"]);

  if (!wrote) {
    throw new Error("approval conflict: step is no longer awaiting approval");
  }

  await updateRunState(db, runId, { status: "running" }, ["awaiting_approval", "continuing"]);
  await advance(db, runId);
}

/**
 * Run-level retry: re-run a failed run from a chosen step.
 *
 * The retry rule everything downstream depends on: a retry writes NEW rows at
 * attempt_number = max + 1 — for the chosen step AND every transitive
 * dependent that already ran (their inputs may change, so their old results
 * are stale). Old attempt rows are never touched; they are the audit trail.
 *
 * The new rows are enqueued at status='queued' BEFORE the run flips back to
 * 'running', so a crash between the two leaves durable, recoverable intent —
 * the finalizer sweep will find the queued rows and drive them.
 */
export async function retryRun(
  db: Db,
  runId: string,
  fromStepId: string,
  ownerId?: string,
): Promise<void> {
  const run = await getRun(db, runId, ownerId);
  if (!run) throw new Error(`no such run: ${runId}`);
  if (run.status !== "failed") throw new Error(`retry requires a failed run (status: ${run.status})`);

  const steps = run.plan.steps;
  if (!steps.some((s) => s.id === fromStepId)) throw new Error(`unknown step: ${fromStepId}`);

  // BFS the transitive dependents of the chosen step.
  const resetSet = new Set<string>([fromStepId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of steps) {
      if (resetSet.has(s.id)) continue;
      if ((s.depends_on ?? []).some((d) => resetSet.has(d))) {
        resetSet.add(s.id);
        grew = true;
      }
    }
  }

  const client = await db.connect();
  try {
    await client.query("begin");
    const txDb = client as unknown as Db;

    const reopened = await updateRunState(
      txDb,
      runId,
      { status: "running", error_message: null, error_step_id: null, completed_at: null },
      ["failed"],
    );
    if (!reopened) {
      await client.query("rollback");
      throw new Error(`retry conflict: run ${runId} is no longer failed`);
    }

    for (const stepId of resetSet) {
      const def = steps.find((s) => s.id === stepId)!;
      const maxAttempt = await getMaxAttempt(txDb, runId, stepId);
      if (maxAttempt === 0) continue; // never ran (downstream of the failure) — will run naturally
      await client.query(
        `insert into step_executions
           (run_id, step_id, step_type, iteration_index, attempt_number, status)
         values ($1, $2, $3, 0, $4, 'queued')
         on conflict on constraint uniq_step_execution_natural_key do nothing`,
        [runId, stepId, def.type, maxAttempt + 1],
      );
    }

    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await advance(db, runId);
}

/**
 * Cancel: flip ONE row. The database trigger cascades 'cancelled' onto every
 * non-terminal step row; workers discover it when their guarded terminal
 * writes no-op. No process is asked to cooperate — the truth changed, and
 * everyone downstream of the truth finds out.
 */
export async function cancelRun(
  db: Db,
  runId: string,
  ownerId?: string,
): Promise<boolean> {
  return updateRunState(
    db, runId,
    { status: "cancelled", completed_at: "now", current_step_id: null },
    ["running", "continuing", "awaiting_approval"],
    ownerId,
  );
}
