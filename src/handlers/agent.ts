// An AI agent is just a step type.
//
// This handler is architecturally identical to for_each — it runs NO agent
// code. It enqueues exactly one child row (the agent) onto the same worker
// queue that runs fan-out children, parks itself, and returns 'continuing'.
// The agent's multi-iteration loop executes on the worker (src/agent-sim.ts),
// which means it inherits, for free and unchanged: claims, leases,
// heartbeats, crash reclaim, retries, cancellation cascade, and the fan-in
// continuation.
//
// That inheritance is the whole thesis of Part II of this repo: don't build a
// second engine for agents. Make the agent a unit of work in the engine you
// already trust.
import { parkStepRow } from "../state.js";
import type { StepHandler } from "../types.js";

export const agentHandler: StepHandler = {
  type: "agent",
  async execute(ctx) {
    const { step, stepRow } = ctx;
    if (!step.goal || !step.script?.length) {
      return { signal: "failed", error: `step ${step.id}: agent needs goal + script` };
    }

    await ctx.db.query(
      `insert into step_executions
         (run_id, step_id, step_type, iteration_index, attempt_number, status, input)
       values ($1, $2, 'agent_run', 0, $3, 'queued', $4)
       on conflict on constraint uniq_step_execution_natural_key do nothing`,
      [ctx.runId, step.id, stepRow.attempt_number, JSON.stringify({ goal: step.goal, script: step.script })],
    );

    await parkStepRow(
      ctx.db,
      stepRow.id,
      "awaiting_children",
      { _agent_state: { goal: step.goal } },
      ["running"],
    );
    return { signal: "continuing" };
  },
};
