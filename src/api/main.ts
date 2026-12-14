import "../../demo/tasks.js";
import { getDatabaseUrl, newPool } from "../db.js";
import { createApiServer, parseCorsOrigins } from "./server.js";
import { getSessionSecret } from "./session.js";

const port = Number(process.env.PORT ?? 3001);
// Fail fast on missing required production configuration.
getDatabaseUrl();
const sessionSecret = getSessionSecret();
const allowedOrigins = parseCorsOrigins();
const db = newPool(undefined, "api");
const server = createApiServer(db, { sessionSecret, allowedOrigins });

server.listen(port, () => {
  console.log(`[latchline-api] listening on http://localhost:${port}`);
});

const shutdown = async () => {
  console.log("[latchline-api] shutting down...");
  server.close();
  await db.end();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
