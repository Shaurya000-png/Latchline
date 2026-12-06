// ============================================================================
// state.ts — the write chokepoints and the canonical "current attempt" read.
//
// Rule: EVERY workflow_runs state-machine UPDATE in this codebase goes through
// updateRunState / markRunFailed. No other file touches that table with an
// UPDATE. A structural test (test/chokepoint.test.ts) walks the source tree
// and fails the build if any file bypasses this module — because in a layered
// state model, "two rows that should agree" only stay in agreement if there is
// exactly one door to write through. Code review alone stops enforcing this
// the day the codebase outgrows one reviewer's head; a structural test never
// stops.
// ============================================================================
import type { Db } from "./db.js";
import type {
  RunStatus,
  StepExecutionRow,
  StepStatus,
  WorkflowRunRow,
} from "./types.js";

// ----------------------------------------------------------------------------
// Run-level chokepoint
// ----------------------------------------------------------------------------

export interface RunStatePatch {
  status?: RunStatus;
  current_step_id?: string | null;
  error_message?: string | null;
  error_step_id?: string | null;
  completed_at?: "now" | null;
}

/**
 * The single door for run-level state transitions.
 *
 * `guardStatuses` makes every transition a compare-and-set: the UPDATE only
 * applies if the run is currently in one of the expected states. This is how
 * a cancelled run stays cancelled — a slow orchestrator that lost a race
 * writes zero rows instead of resurrecting the run. Returns true if the
 * transition applied.
 */
export async function updateRunState(
  db: Db,
  runId: string,
  patch: RunStatePatch,
  guardStatuses: RunStatus[],
  ownerId?: string,
): Promise<boolean> {
  const sets: string[] = ["updated_at = now()"];
  const params: unknown[] = [runId];

  const push = (frag: string, val: unknown) => {
    params.push(val);
    sets.push(`${frag} = $${params.length}`);
  };

  if (patch.status !== undefined) push("status", patch.status);
  if (patch.current_step_id !== undefined) push("current_step_id", patch.current_step_id);
  if (patch.error_message !== undefined) push("error_message", patch.error_message);
  if (patch.error_step_id !== undefined) push("error_step_id", patch.error_step_id);
  if (patch.completed_at !== undefined) {
    sets.push(patch.completed_at === "now" ? "completed_at = now()" : "completed_at = null");
  }

  params.push(guardStatuses);
  let where = `where id = $1 and status = any($${params.length})`;
  if (ownerId !== undefined) {
    params.push(ownerId);
    where += ` and owner_id = $${params.length}`;
  }
  const res = await db.query(
    `update workflow_runs set ${sets.join(", ")} ${where}`,
    params,
  );
  return (res.rowCount ?? 0) > 0;
}

/** Terminal-failure path. Kept separate so it is grep-ably deliberate. */
export async function markRunFailed(
  db: Db,
  runId: string,
  stepId: string | null,
  message: string,
): Promise<boolean> {
  return updateRunState(
    db,
    runId,
    {
      status: "failed",
      error_message: message.slice(0, 2000),
      error_step_id: stepId,
      current_step_id: null,
      completed_at: "now",
    },
    ["running", "continuing", "awaiting_approval"],
  );
}

export async function getRun(
  db: Db,
  runId: string,
  ownerId?: string,
): Promise<WorkflowRunRow | null> {
  const res =
    ownerId !== undefined
      ? await db.query(`select * from workflow_runs where id = $1 and owner_id = $2`, [
          runId,
          ownerId,
        ])
      : await db.query(`select * from workflow_runs where id = $1`, [runId]);
  return (res.rows[0] as WorkflowRunRow | undefined) ?? null;
}

// ----------------------------------------------------------------------------
// Step-level helpers
// ----------------------------------------------------------------------------

export async function getStepRows(db: Db, runId: string): Promise<StepExecutionRow[]> {
  const res = await db.query(
    `select * from step_executions where run_id = $1 order by id`,
    [runId],
  );
  return res.rows as StepExecutionRow[];
}

export async function getParentStepRows(db: Db, runId: string): Promise<StepExecutionRow[]> {
  const res = await db.query(
    `select * from step_executions
     where run_id = $1 and step_type in ('task','for_each','approval','agent')
     order by id`,
    [runId],
  );
  return res.rows as StepExecutionRow[];
}

/**
 * Guarded terminal write for a step row. The status guard is load-bearing:
 * if a reclaim or a cancel got there first, this write applies to zero rows
 * and the caller must treat the row as no longer theirs.
 */
export async function finalizeStepRow(
  db: Db,
  id: string,
  status: Extract<StepStatus, "succeeded" | "failed" | "skipped">,
  fields: { output?: unknown; error?: string },
  guardStatuses: StepStatus[],
): Promise<boolean> {
  const res = await db.query(
    `update step_executions
     set status = $2,
         output = coalesce($3::jsonb, output),
         error  = coalesce($4, error),
         claimed_by = null,
         lease_expires_at = null,
         updated_at = now()
     where id = $1 and status = any($5)`,
    [
      id,
      status,
      fields.output === undefined ? null : JSON.stringify(fields.output),
      fields.error ?? null,
      guardStatuses,
    ],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Park a live row at a waiting status (awaiting_children / awaiting_approval),
 * optionally merging a marker object into metadata. Parents park while their
 * children run; approvals park while a human decides. Guarded like every
 * other transition.
 */
export async function renewWorkerLease(
  db: Db,
  id: string,
  workerId: string,
  leaseSeconds: number,
): Promise<boolean> {
  const res = await db.query(
    `update step_executions
     set lease_expires_at = now() + make_interval(secs => $3), updated_at = now()
     where id = $1 and claimed_by = $2 and status in ('claimed','running')`,
    [id, workerId, leaseSeconds],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function completeWorkerStep(
  db: Db,
  id: string,
  workerId: string,
  output: unknown,
): Promise<boolean> {
  const res = await db.query(
    `update step_executions
     set status = 'succeeded', output = $3, claimed_by = null,
         lease_expires_at = null, updated_at = now()
     where id = $1 and claimed_by = $2 and status = 'running'`,
    [id, workerId, JSON.stringify(output ?? null)],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function parkStepRow(
  db: Db,
  id: string,
  status: Extract<StepStatus, "awaiting_children" | "awaiting_approval">,
  metadataPatch: Record<string, unknown> | null,
  guardStatuses: StepStatus[],
): Promise<boolean> {
  const res = await db.query(
    `update step_executions
     set status = $2,
         metadata = metadata || coalesce($3::jsonb, '{}'::jsonb),
         updated_at = now()
     where id = $1 and status = any($4)`,
    [id, status, metadataPatch ? JSON.stringify(metadataPatch) : null, guardStatuses],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Canonical "what's the next attempt number for this step" lookup. */
export async function getMaxAttempt(
  db: Db,
  runId: string,
  stepId: string,
): Promise<number> {
  const res = await db.query(
    `select coalesce(max(attempt_number), 0) as max
     from step_executions where run_id = $1 and step_id = $2`,
    [runId, stepId],
  );
  return Number(res.rows[0]?.max ?? 0);
}

// ----------------------------------------------------------------------------
// pickCurrentAttempts — the canonical multi-attempt collapse.
//
// Because retries are append-only, one logical step can own several rows. Any
// reader asking "what is the CURRENT state of this step?" must collapse them —
// and naive MAX(attempt_number) is wrong. Example from production: a step
// succeeded on attempt 1, then a redundant attempt 2 was cancelled by an
// operator. MAX() says "cancelled"; the truth is "succeeded". The collapse
// therefore orders by STATUS PRIORITY first, attempt number second.
//
// Identity is (step_id, iteration_index, step_type) — all three. A fan-out
// parent and its first child share (step_id, 0) and differ only by step_type;
// trim the key and they collapse into one another. Every consumer imports THIS
// function; per-consumer dedup logic diverges silently.
// ----------------------------------------------------------------------------

export const STATUS_PRIORITY: Record<StepStatus, number> = {
  running: 1,
  claimed: 1,
  awaiting_children: 2,
  awaiting_approval: 3,
  // queued outranks succeeded: the only writers of parent-grain queued rows
  // are run-level retry and stale-reclaim, both of which MEAN "re-run this
  // step" — an explicit re-enqueue supersedes an old success.
  queued: 4,
  succeeded: 5,
  failed: 6,
  dead_letter: 6,
  skipped: 7,
  cancelled: 8,
};

export function pickCurrentAttempts(rows: StepExecutionRow[]): StepExecutionRow[] {
  const best = new Map<string, StepExecutionRow>();
  for (const row of rows) {
    const key = `${row.step_id} ${row.iteration_index} ${row.step_type}`;
    const prev = best.get(key);
    if (!prev) {
      best.set(key, row);
      continue;
    }
    const p = STATUS_PRIORITY[row.status];
    const q = STATUS_PRIORITY[prev.status];
    if (p < q || (p === q && row.attempt_number > prev.attempt_number)) {
      best.set(key, row);
    }
  }
  return [...best.values()];
}
