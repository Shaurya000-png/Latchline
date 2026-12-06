// Worker process entry point. Spawned (and SIGKILLed, and respawned) by the
// demo drivers. Deliberately boring: register tasks, open a pool, loop.
// There is no graceful-shutdown handler because the entire design premise is
// that workers never get to shut down gracefully.
import "./tasks.js";
import { newPool } from "../src/db.js";
import { runWorkerLoop, workerConfigFromEnv } from "../src/worker.js";

const db = newPool();
const cfg = workerConfigFromEnv();
console.log(`[${cfg.workerId}] online (pid ${process.pid})`);

runWorkerLoop(db, cfg).catch((err) => {
  console.error(`[${cfg.workerId}] crashed:`, err);
  process.exit(1);
});
