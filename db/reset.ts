// Drop and re-apply db/schema.sql. The demo database is disposable on
// purpose — every demo starts from a clean, known state.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  assertSafeDisposableDatabase,
  getDatabaseUrl,
  getDirectDatabaseUrl,
  newDirectPool,
} from "../src/db.js";

const schemaPath = join(dirname(fileURLToPath(import.meta.url)), "schema.sql");

export async function resetDatabase(): Promise<void> {
  assertSafeDisposableDatabase(getDatabaseUrl(), "database reset");
  assertSafeDisposableDatabase(getDirectDatabaseUrl(), "database reset");
  const pool = newDirectPool(2, "reset");
  try {
    await pool.query(`
      drop table if exists agent_tool_ledger, agent_traces, side_effects,
        step_execution_events, step_executions, workflow_runs cascade;
      drop function if exists claim_jobs(text, int, int);
      drop function if exists reclaim_expired(int, int, int);
      drop function if exists emit_step_execution_event() cascade;
      drop function if exists cascade_cancel_step_executions() cascade;
    `);
    await pool.query(readFileSync(schemaPath, "utf8"));
  } finally {
    await pool.end();
  }
}

// Allow `npm run db:reset` to invoke this file directly.
if (process.argv[1]?.replace(/\\/g, "/").endsWith("db/reset.ts")) {
  resetDatabase()
    .then(() => console.log("schema applied"))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
