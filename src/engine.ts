// ============================================================================
// engine.ts — the DAG kernel: the WRAPPER around every step.
//
// The wrapper/handler split is the engine's cleanest idea. The wrapper owns
// everything generic: idempotent re-entry, the Site-1 "running" checkpoint,
// dispatching to the handler, the size guard, the Site-2 outcome write, and
// the run-level state machine. A handler owns only its type-specific work.
// The seam between them is a five-variant discriminated union.
//
// The wrapper is also STATELESS and RE-ENTRANT. advance() can be called by
// the original orchestrator, by a worker's continuation, or by the finalizer
// sweep — concurrently. Safety does not come from "only one process runs
// this"; it comes from every write being an atomic compare-and-set against
// the database. When two advances race a step, exactly one insert/update
// wins and the loser reads back "someone owns this" and moves on.
// ============================================================================
import type { Db } from "./db.js";
import { computeLevels } from "./dag.js";
import { resolveHandler } from "./handlers/index.js";
import {
  finalizeStepRow,
  getParentStepRows,
  getRun,
  markRunFailed,
  parkStepRow,
  pickCurrentAttempts,
  updateRunState,
} from "./state.js";
import { resolveTemplates } from "./template.js";
import type {
  HandlerResult,
  StepDef,
  StepExecutionRow,
  WorkflowPlan,
  WorkflowRunRow,
} from "./types.js";

export const ENGINE_CONFIG = {
  /** Fail fast if a handler's output would bloat the state table (bytes).
   *  Kept below the database CHECK so the code path fails before the DB does.
   *  Bulk data belongs behind a reference — see docs/01 (claim-check). */
  maxStepOutputBytes: Number(process.env.MAX_STEP_OUTPUT_BYTES ?? 200_000),
};

type StepOutcome =
  | { kind: "ok"; output: unknown }
  | { kind: "skipped" }
  | { kind: "failed"; error: string }
  | { kind: "parked_approval" }
  | { kind: "parked_children" }
  /** Another process owns this step right now — stop walking, don't touch. */
  | { kind: "in_flight" };

const TERMINAL_RUN = new Set(["completed", "failed", "cancelled"]);

/**
 * Create a run and advance it. The plan is validated, then SNAPSHOTTED onto
 * the run row — from this point on the engine never reads the definition
 * again. A definition edited mid-run cannot reshape a live run.
 */
export async function startRun(
  db: Db,
  name: string,
  plan: WorkflowPlan,
  opts: { async?: boolean; ownerId?: string } = {},
): Promise<string> {
  computeLevels(plan); // validate (unique ids, deps exist, acyclic) BEFORE persisting
  const res = await db.query(
    `insert into workflow_runs (name, plan, status, owner_id) values ($1, $2, 'running', $3) returning *`,
    [name, JSON.stringify(plan), opts.ownerId ?? null],
  );
  const run = res.rows[0] as WorkflowRunRow;
  const runId = run.id;
  if (opts.async) {
    // Fire-and-forget for HTTP request handlers: if this process dies before
    // advance() completes, finalizerSweep() recovers the 'running' run.
    void advance(db, runId, { initialRun: run, isNewRun: true }).catch((err) => {
      console.error(`[engine] async advance failed for run ${runId}:`, err);
    });
  } else {
    await advance(db, runId, { initialRun: run, isNewRun: true });
  }
  return runId;
}

/**
 * Walk the DAG from durable state — the single re-entry point for every
 * path: fresh runs, worker continuations, approval resumes, run-level
 * retries, and the finalizer sweep. Levels execute in order; steps within a
 * level execute concurrently. The walk stops at the first level containing
 * a parked or in-flight step, records the appropriate run status, and
 * EXITS. Something else (a worker fan-in, a human, a sweep) will call
 * advance() again when the world has changed.
 */
export async function advance(
  db: Db,
  runId: string,
  opts: { initialRun?: WorkflowRunRow; isNewRun?: boolean } = {},
): Promise<void> {
  const run = opts.initialRun ?? (await getRun(db, runId));
  if (!run || TERMINAL_RUN.has(run.status)) return;

  const plan = run.plan;
  const levels = computeLevels(plan);
  const rows = opts.isNewRun ? [] : await getParentStepRows(db, runId);

  // Collapse multi-attempt rows to the current attempt, at the PARENT grain
  // only (children have their own step_types and belong to the fan-in).
  const parentTypes = new Set(plan.steps.map((s) => s.type as string));
  const current = new Map<string, StepExecutionRow>();
  for (const row of pickCurrentAttempts(rows.filter((r) => parentTypes.has(r.step_type)))) {
    const def = plan.steps.find((s) => s.id === row.step_id);
    if (def && def.type === row.step_type) current.set(row.step_id, row);
  }

  const stepOutputs = new Map<string, unknown>();
  for (const [stepId, row] of current) {
    if (row.status === "succeeded") stepOutputs.set(stepId, row.output);
  }

  for (let levelIdx = 0; levelIdx < levels.length; levelIdx++) {
    const level = levels[levelIdx]!;
    // Cancellation is a run-level fact; re-check it at subsequent level boundaries.
    if (levelIdx > 0) {
      const fresh = await getRun(db, runId);
      if (!fresh || fresh.status === "cancelled" || TERMINAL_RUN.has(fresh.status)) return;
    }

    const outcomes = await Promise.all(
      level.map((step) => executeOneStep(db, run, step, current.get(step.id), stepOutputs)),
    );

    let parkedApproval = false;
    let parkedChildren = false;
    let inFlight = false;

    for (let i = 0; i < level.length; i++) {
      const step = level[i]!;
      const outcome = outcomes[i]!;
      switch (outcome.kind) {
        case "ok":
          stepOutputs.set(step.id, outcome.output);
          break;
        case "skipped":
          break;
        case "failed": {
          if ((step.on_failure ?? "stop") === "stop") {
            await markRunFailed(db, runId, step.id, outcome.error);
            return;
          }
          stepOutputs.set(step.id, null); // failed-but-continue: dependents see null
          break;
        }
        case "parked_approval":
          parkedApproval = true;
          break;
        case "parked_children":
          parkedChildren = true;
          break;
        case "in_flight":
          inFlight = true;
          break;
      }
    }

    if (parkedApproval) {
      await updateRunState(db, runId, { status: "awaiting_approval" }, ["running", "continuing"]);
      return;
    }
    if (parkedChildren) {
      await updateRunState(db, runId, { status: "continuing" }, ["running", "continuing"]);
      return;
    }
    if (inFlight) return; // whoever owns the step will re-enter advance()
  }

  await updateRunState(
    db,
    runId,
    { status: "completed", completed_at: "now", current_step_id: null },
    ["running", "continuing"],
  );
}

// ----------------------------------------------------------------------------
// One step, idempotently.
// ----------------------------------------------------------------------------
async function executeOneStep(
  db: Db,
  run: WorkflowRunRow,
  step: StepDef,
  currentRow: StepExecutionRow | undefined,
  stepOutputs: Map<string, unknown>,
): Promise<StepOutcome> {
  // Route on the current attempt's durable status first. This switch is the
  // idempotency of the whole engine: re-entering a half-finished run does
  // nothing twice, because every case either returns a settled fact or
  // performs a guarded takeover.
  if (currentRow) {
    switch (currentRow.status) {
      case "succeeded":
        return { kind: "ok", output: currentRow.output };
      case "skipped":
        return { kind: "skipped" };
      case "failed":
      case "dead_letter":
        return { kind: "failed", error: currentRow.error ?? "step failed" };
      case "cancelled":
        return { kind: "failed", error: "step was cancelled" };
      case "running":
      case "claimed":
        return { kind: "in_flight" };
      case "awaiting_approval":
        return { kind: "parked_approval" };
      case "awaiting_children":
        return { kind: "parked_children" };
      case "queued": {
        // A queued PARENT-grain row means "re-run this step here": either a
        // run-level retry enqueued it, or reclaim requeued a stale inline
        // step whose orchestrator died. Atomic takeover: exactly one
        // process flips queued -> running and executes. The available_after
        // guard honors reclaim's backoff — a row parked for later must not
        // be taken over early just because a sweep advanced the run.
        const resolvedInput = resolveTemplates(step.input, stepOutputs) ?? null;
        const res = await db.query(
          `update step_executions
           set status = 'running', input = $2, updated_at = now()
           where id = $1 and status = 'queued' and available_after <= now()
           returning *`,
          [currentRow.id, JSON.stringify(resolvedInput)],
        );
        if (!res.rowCount) return { kind: "in_flight" };
        return runHandler(db, run, step, res.rows[0] as StepExecutionRow, stepOutputs);
      }
    }
  }

  // First execution: write the Site-1 "running" checkpoint. The INSERT is the
  // race arbiter — two concurrent advances both try it; the natural key lets
  // exactly one through, and the loser reads "in flight" and walks away.
  // (Run-level retries never reach this branch: retryRun pre-enqueues their
  // rows durably, so they arrive via the queued-takeover path above.)
  const attempt = 1;
  const resolvedInput = resolveTemplates(step.input, stepOutputs) ?? null;
  const res = await db.query(
    `insert into step_executions
       (run_id, step_id, step_type, iteration_index, attempt_number, status, input)
     values ($1, $2, $3, 0, $4, 'running', $5)
     on conflict on constraint uniq_step_execution_natural_key do nothing
     returning *`,
    [run.id, step.id, step.type, attempt, JSON.stringify(resolvedInput)],
  );
  if (!res.rowCount) return { kind: "in_flight" };
  return runHandler(db, run, step, res.rows[0] as StepExecutionRow, stepOutputs);
}

async function runHandler(
  db: Db,
  run: WorkflowRunRow,
  step: StepDef,
  stepRow: StepExecutionRow,
  stepOutputs: Map<string, unknown>,
): Promise<StepOutcome> {
  let result: HandlerResult;
  try {
    const handler = resolveHandler(step);
    result = await handler.execute({
      db,
      runId: run.id,
      step,
      stepRow,
      resolvedInput: stepRow.input,
      stepOutputs,
    });
  } catch (err) {
    result = { signal: "failed", error: err instanceof Error ? err.message : String(err) };
  }

  // The size guard runs the instant a handler returns — a regressing handler
  // fails fast at the boundary instead of polluting the state table.
  if (result.signal === "completed" && result.output !== undefined) {
    const bytes = Buffer.byteLength(JSON.stringify(result.output));
    if (bytes > ENGINE_CONFIG.maxStepOutputBytes) {
      result = {
        signal: "failed",
        error: `step output is ${bytes} bytes (guard: ${ENGINE_CONFIG.maxStepOutputBytes}). ` +
          `Write bulk data to its own table and return a reference (claim-check).`,
      };
    }
  }

  // Site 2: the outcome write. Every branch is guarded on status='running',
  // which stops a cancel (status now 'cancelled') and the common reclaim case
  // (status back to 'queued') from being overwritten. One honest asterisk:
  // inline rows carry no ownership token, so if a reclaim requeued this row
  // AND a takeover already re-flipped it to 'running', a slow first executor's
  // write can still land (ABA on the status value). That window is tolerated
  // here by design — handlers are deterministic and effects are idempotency-
  // keyed, so double execution converges — and the worker path, where work is
  // arbitrary, carries the full claimed_by fencing instead. See docs/02.
  switch (result.signal) {
    case "completed": {
      const wrote = await finalizeStepRow(
        db, stepRow.id, "succeeded", { output: result.output ?? null }, ["running"],
      );
      return wrote ? { kind: "ok", output: result.output ?? null } : { kind: "in_flight" };
    }
    case "failed": {
      await finalizeStepRow(db, stepRow.id, "failed", { error: result.error }, ["running"]);
      return { kind: "failed", error: result.error };
    }
    case "skipped": {
      await finalizeStepRow(db, stepRow.id, "skipped", {}, ["running"]);
      return { kind: "skipped" };
    }
    case "paused": {
      const parked = await parkStepRow(db, stepRow.id, "awaiting_approval", null, ["running"]);
      return parked ? { kind: "parked_approval" } : { kind: "in_flight" };
    }
    case "continuing":
      // The handler parked its own row (awaiting_children) after enqueueing
      // children. Nothing to write here.
      return { kind: "parked_children" };
  }
}
