import type { Db } from "../src/db.js";
import { getRun } from "../src/state.js";
import type { RunStatus } from "../src/types.js";

const SETTLED: RunStatus[] = ["completed", "failed", "cancelled", "awaiting_approval"];

/** Poll until the run reaches a settled state (terminal or parked-for-human). */
export async function waitForRun(
  db: Db,
  runId: string,
  timeoutMs = 60_000,
): Promise<RunStatus> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = await getRun(db, runId);
    if (run && SETTLED.includes(run.status)) return run.status;
    if (Date.now() > deadline) throw new Error(`timeout waiting for run ${runId} (status: ${run?.status})`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
