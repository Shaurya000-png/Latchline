import "../demo/tasks.js";
import { newPool } from "./db.js";
import { startSweeps, sweepConfigFromEnv } from "./sweeps.js";

const db = newPool(undefined, "sweeper");
const cfg = sweepConfigFromEnv();
const intervalMs = Number(process.env.SWEEP_INTERVAL_MS ?? 1500);

console.log(
  `[latchline-sweeper] online (pid ${process.pid}, interval=${intervalMs}ms, maxRetries=${cfg.maxRetries})`,
);

const stop = startSweeps(db, cfg, intervalMs, (requeued, deadLettered) => {
  console.log(
    `[latchline-sweeper] reclaimed ${requeued} expired lease(s), dead-lettered ${deadLettered}`,
  );
});

const shutdown = async () => {
  console.log("[latchline-sweeper] shutting down...");
  stop();
  await db.end();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
