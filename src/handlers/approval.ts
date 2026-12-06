// A human gate. The handler does nothing but return 'paused' — the wrapper
// parks the step at awaiting_approval and the run at awaiting_approval, and
// the process EXITS. Nothing polls, nothing sleeps, nothing holds a
// connection open. Days later, resumeApproval() re-enters the engine from
// durable state as if no time had passed. Parking is free when the state
// lives in the database instead of the process.
import type { StepHandler } from "../types.js";

export const approvalHandler: StepHandler = {
  type: "approval",
  async execute() {
    return { signal: "paused" };
  },
};
