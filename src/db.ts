import pg from "pg";

export function getDatabaseUrl(): string {
  const configured = process.env.DATABASE_URL?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    throw new Error("DATABASE_URL environment variable is required in production");
  }
  return "postgres://postgres:postgres@localhost:5433/engine";
}

export const DATABASE_URL = getDatabaseUrl();

/**
 * Every process (orchestrator, worker, sweeper, API) opens its own
 * small pool. There is no shared in-process state to protect — coordination
 * happens entirely through row locks in the database.
 */
export function newPool(max = Number(process.env.PG_POOL_MAX ?? 5)): pg.Pool {
  return new pg.Pool({ connectionString: getDatabaseUrl(), max });
}

export type Db = pg.Pool;
