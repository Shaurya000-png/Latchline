import "../demo/tasks.js";
import { newPool } from "./db.js";
import { runWorkerLoop, workerConfigFromEnv } from "./worker.js";

const db = newPool(undefined, "worker");
const cfg = workerConfigFromEnv();
const ac = new AbortController();

console.log(`[latchline-worker] ${cfg.workerId} online (pid ${process.pid})`);

const shutdown = () => {
  console.log(`[latchline-worker] ${cfg.workerId} draining...`);
  ac.abort();
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

runWorkerLoop(db, cfg, { signal: ac.signal })
  .then(async () => {
    await db.end();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error(`[latchline-worker] ${cfg.workerId} crashed:`, err);
    await db.end();
    process.exit(1);
  });
