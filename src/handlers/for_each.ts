// Fan-out. One step explodes into N queued child rows that the worker pool
// chews through in parallel, across processes, with leases and retries.
//
// The parent is a PURE PARK: it inserts the children, parks itself at
// awaiting_children with a state marker, and returns 'continuing'. It does
// not execute anything — the workers do, and the continuation (fan-in) module
// aggregates the children back into the parent when the last one lands.
//
// Both writes are idempotent:
//   * child INSERTs hit the 5-column natural key with ON CONFLICT DO NOTHING,
//     so a crashed-and-re-entered parent never duplicates children;
//   * the park UPDATE is guarded on status='running', so a re-entry that lost
//     the race no-ops.
import { parkStepRow } from "../state.js";
import { resolveTemplates } from "../template.js";
import type { StepHandler } from "../types.js";

export const forEachHandler: StepHandler = {
  type: "for_each",
  async execute(ctx) {
    const { step, stepRow } = ctx;
    if (!step.items || !step.item_task) {
      return { signal: "failed", error: `step ${step.id}: for_each needs items + item_task` };
    }

    const items = resolveTemplates(step.items, ctx.stepOutputs);
    if (!Array.isArray(items)) {
      return { signal: "failed", error: `step ${step.id}: items did not resolve to an array` };
    }
    const maxFanOut = Number(process.env.MAX_FOR_EACH_ITEMS ?? 100);
    if (items.length > maxFanOut) {
      return {
        signal: "failed",
        error: `step ${step.id}: fan-out (${items.length}) exceeds limit (${maxFanOut})`,
      };
    }
    if (items.length === 0) {
      // An empty fan-out is a completed fan-out. Do NOT park with zero
      // children — nothing would ever wake the parent.
      return { signal: "completed", output: { items: [], total: 0, succeeded: 0, failed: 0 } };
    }

    // Single batched INSERT using unnest() instead of N sequential round trips,
    // preserving idempotency via ON CONFLICT DO NOTHING.
    const indices = items.map((_, i) => i);
    const inputs = items.map((item) => JSON.stringify({ item, item_task: step.item_task }));
    await ctx.db.query(
      `insert into step_executions
         (run_id, step_id, step_type, iteration_index, attempt_number, status, input)
       select $1, $2, 'for_each_iteration', idx, $3, 'queued', inp::jsonb
       from unnest($4::int[], $5::text[]) as t(idx, inp)
       on conflict on constraint uniq_step_execution_natural_key do nothing`,
      [ctx.runId, step.id, stepRow.attempt_number, indices, inputs],
    );

    await parkStepRow(
      ctx.db,
      stepRow.id,
      "awaiting_children",
      { _foreach_state: { total: items.length, item_task: step.item_task } },
      ["running"],
    );
    return { signal: "continuing" };
  },
};
