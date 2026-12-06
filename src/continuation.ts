// ============================================================================
// Fan-in. When a fan-out step's last child lands, SOMETHING must notice,
// aggregate the children into the parent, and advance the DAG. That
// something is here.
//
// It is called from two places, on purpose:
//   1. The worker, after each job it terminalizes (the fast path).
//   2. The finalizer sweep, on a timer (the correctness path).
// The fast path is fire-and-forget and allowed to be lost — a worker can die
// one instruction after its last child commits. The sweep guarantees the
// fan-in still happens. Every fire-and-forget message in a distributed
// system needs a timer that notices it was dropped. (Failure Museum #7: the
// safety net we deleted.)
//
// It is also called CONCURRENTLY, on purpose: two workers can finish the
// last two children simultaneously and both arrive here. The parent
// finalize is a guarded compare-and-set on awaiting_children — one caller
// wins, both call advance(), and advance() is re-entrant.
// ============================================================================
import type { Db } from "./db.js";
import { advance } from "./engine.js";
import { finalizeStepRow, getRun } from "./state.js";
import type { StepExecutionRow } from "./types.js";

const CHILD_TERMINAL = new Set(["succeeded", "failed", "skipped", "cancelled", "dead_letter"]);

export async function runContinuation(db: Db, runId: string, stepId: string): Promise<void> {
  const parentRes = await db.query(
    `select id, step_type, attempt_number from step_executions
     where run_id = $1 and step_id = $2 and status = 'awaiting_children'
       and step_type in ('for_each','agent')
     order by attempt_number desc limit 1`,
    [runId, stepId],
  );
  const parent = parentRes.rows[0] as
    | { id: string; step_type: string; attempt_number: number }
    | undefined;
  if (!parent) return;

  // Children of the CURRENT attempt only — a retried fan-out gets fresh
  // children at the new attempt number; old-attempt children are audit.
  const childRes = await db.query(
    `select status, output, error from step_executions
     where run_id = $1 and step_id = $2 and attempt_number = $3
       and step_type in ('for_each_iteration','agent_run')
     order by iteration_index`,
    [runId, stepId, parent.attempt_number],
  );
  const children = childRes.rows as Pick<StepExecutionRow, "status" | "output" | "error">[];

  const pending = children.filter((c) => !CHILD_TERMINAL.has(c.status));
  if (children.length === 0 || pending.length > 0) return; // fired early — idempotent no-op

  const run = await getRun(db, runId);
  if (!run || ["completed", "failed", "cancelled"].includes(run.status)) return;

  const failed = children.filter((c) => c.status !== "succeeded");
  const stepDef = run.plan.steps.find((s) => s.id === stepId);

  const output =
    parent.step_type === "agent"
      ? children[0]!.output // an agent parent has exactly one child: the agent itself
      : {
          items: children.map((c) =>
            c.status === "succeeded" ? c.output : { _failed: true, status: c.status, error: c.error },
          ),
          total: children.length,
          succeeded: children.length - failed.length,
          failed: failed.length,
        };

  if (failed.length > 0 && (stepDef?.on_failure ?? "stop") === "stop") {
    await finalizeStepRow(
      db, parent.id, "failed",
      { output, error: `${failed.length}/${children.length} children failed` },
      ["awaiting_children"],
    );
  } else {
    await finalizeStepRow(db, parent.id, "succeeded", { output }, ["awaiting_children"]);
  }
  // Guarded write: in a double-continuation race the loser writes 0 rows.
  // Both still advance — advance() tolerates over-calling by design.

  await advance(db, runId, { initialRun: run });
}
