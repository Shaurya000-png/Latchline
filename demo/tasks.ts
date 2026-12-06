// Demo task registrations. Imported (for its side effects) by every process
// that might execute work: the demo drivers AND every spawned worker. The
// engine itself never imports this file — it orchestrates names.
import { registerTask } from "../src/task-registry.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Produce N work items. */
registerTask("make_items", async (input) => {
  const { count } = (input ?? {}) as { count?: unknown };
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > 100) {
    throw new Error("make_items count must be an integer between 0 and 100");
  }
  return {
    items: Array.from({ length: count }, (_, i) => ({ id: i, payload: `item-${i}` })),
  };
});

/**
 * The fan-out workhorse. Records its side effect through the idempotency
 * helper FIRST, then simulates the rest of the work with a sleep.
 *
 * The ordering is load-bearing for the chaos demo's honesty: with the effect
 * recorded up front, a SIGKILL during the sleep strands a job whose effect
 * already exists — so the reclaimed re-execution actually COLLIDES with the
 * idempotency key (effect_inserted=false) and the exactly-once mechanism is
 * genuinely exercised. (With the sleep first, kills land before any effect
 * exists and the dedup branch never runs — a chaos test that can't fail.
 * An independent review caught exactly that; this ordering is the fix.)
 */
registerTask("process_item", async (input, ctx) => {
  const item = input as { id: number; payload: string };
  const inserted = await ctx.effect({ processed: item.payload, attempt: ctx.attemptNumber });
  await sleep(350 + (item.id % 5) * 90); // 350–710ms of "work"
  return { id: item.id, processed: true, effect_inserted: inserted };
});

/** Summarize upstream fan-out results. */
registerTask("summarize", async (input) => {
  const { results } = input as { results: { total: number; succeeded: number; failed: number } };
  return {
    summary: `${results.succeeded}/${results.total} items processed, ${results.failed} failed`,
  };
});

/** Fails on its first queue execution, succeeds on the retry — demonstrates
 *  same-row queue retry with backoff (retries+1, not a new attempt row). */
registerTask("flaky_item", async (input, ctx) => {
  if (ctx.retries === 0) throw new Error("transient glitch (works on retry)");
  const item = input as { id: number; payload: string };
  await ctx.effect({ processed: item.payload, recovered: true });
  return { id: item.id, processed: true, recovered_on_retry: ctx.retries };
});

/** Fails on run attempt 1, succeeds on attempt 2 — demonstrates RUN-level
 *  retry writing a brand-new attempt row while attempt 1 stays as audit. */
registerTask("fragile_step", async (_input, ctx) => {
  if (ctx.attemptNumber === 1) {
    throw new Error("upstream service returned 503 (fixed by the time of the retry)");
  }
  return { recovered: true, attempt: ctx.attemptNumber };
});

/** Trivial finisher used by several demos. */
registerTask("finish", async (input) => ({ done: true, received: input ?? null }));
