// The plainest handler: look the task up in the registry, run it in-process,
// map success/throw onto the completed/failed signals. Everything generic
// (checkpoints, retries at the run level, halt policy) is the wrapper's
// problem — which is exactly why this file is 30 lines.
import { getTask, makeTaskContext } from "../task-registry.js";
import type { StepHandler } from "../types.js";

export const taskHandler: StepHandler = {
  type: "task",
  async execute(ctx) {
    const name = ctx.step.task;
    if (!name) return { signal: "failed", error: `step ${ctx.step.id}: no task specified` };

    try {
      const fn = getTask(name);
      const output = await fn(ctx.resolvedInput, makeTaskContext(ctx.db, ctx.stepRow));
      return { signal: "completed", output };
    } catch (err) {
      return { signal: "failed", error: err instanceof Error ? err.message : String(err) };
    }
  },
};
