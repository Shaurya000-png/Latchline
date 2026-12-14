import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";

function loadEnvFileIfPresent(filename: string): void {
  const filePath = resolve(process.cwd(), filename);
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

const isTestContext =
  process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT !== undefined;
const isProduction = process.env.NODE_ENV === "production";

// Only load local dev env files outside production and outside test runners so
// Render runtime vars remain authoritative and tests never inherit Neon prod URLs.
if (!isProduction && !isTestContext) {
  loadEnvFileIfPresent(".env.local");
  loadEnvFileIfPresent(".env");
}

export function getDatabaseUrl(): string {
  const configured = process.env.DATABASE_URL?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    throw new Error("DATABASE_URL environment variable is required in production");
  }
  return "postgres://postgres:postgres@localhost:5433/engine";
}

/**
 * Direct (non-pooled) PostgreSQL URL for DDL and schema migrations.
 * Requires `DATABASE_URL_UNPOOLED` whenever `DATABASE_URL` points to a
 * Neon `-pooler` endpoint; falls back to `DATABASE_URL` for local/CI Postgres.
 */
export function getDirectDatabaseUrl(): string {
  const unpooled = process.env.DATABASE_URL_UNPOOLED?.trim();
  if (unpooled) return unpooled;
  const pooled = getDatabaseUrl();
  try {
    const parsed = new URL(pooled);
    if (parsed.hostname.includes("-pooler.")) {
      throw new Error(
        "DATABASE_URL_UNPOOLED is required for schema migrations/DDL when DATABASE_URL uses a pooled (-pooler) Neon endpoint",
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("DATABASE_URL_UNPOOLED")) {
      throw err;
    }
  }
  return pooled;
}

const LOCAL_DISPOSABLE_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "postgres"]);

/**
 * Fail-closed guard for destructive database resets and integration tests.
 * Refuses to run in production, against `NEON_BRANCH=production`, or against
 * any non-local host unless explicitly opted into on a non-production branch.
 */
export function assertSafeDisposableDatabase(connectionString: string, operation: string): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error(`Refusing ${operation}: NODE_ENV is production`);
  }
  if (process.env.NEON_BRANCH === "production") {
    throw new Error(`Refusing ${operation}: NEON_BRANCH is production`);
  }

  let hostname: string;
  try {
    hostname = new URL(connectionString).hostname.toLowerCase();
  } catch {
    throw new Error(`Refusing ${operation}: invalid database URL`);
  }

  if (LOCAL_DISPOSABLE_HOSTS.has(hostname)) {
    return;
  }

  if (process.env.ALLOW_REMOTE_DB_RESET === "true") {
    return;
  }

  throw new Error(
    `Refusing ${operation} against non-local host "${hostname}". Destructive resets only target disposable local PostgreSQL unless ALLOW_REMOTE_DB_RESET=true on a non-production branch.`,
  );
}

export const DATABASE_URL = getDatabaseUrl();

if (isTestContext) {
  assertSafeDisposableDatabase(DATABASE_URL, "test database connection");
  if (process.env.DATABASE_URL_UNPOOLED?.trim()) {
    assertSafeDisposableDatabase(
      process.env.DATABASE_URL_UNPOOLED.trim(),
      "test database connection",
    );
  }
}

function sanitizePoolError(err: Error): string {
  const msg = err?.message ? err.message : String(err);
  return msg.replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/gi, "$1[REDACTED]@");
}

function attachPoolErrorListener(pool: pg.Pool, label: string): pg.Pool {
  pool.on("error", (err) => {
    // Neon scale-to-zero or PgBouncer can close idle pooled clients; log and
    // let pg-pool evict and replace the dead client instead of crashing.
    console.error(`[latchline-db:${label}] idle client error: ${sanitizePoolError(err)}`);
  });
  return pool;
}

/**
 * Every process (orchestrator, worker, sweeper, API) opens its own
 * small pool. There is no shared in-process state to protect — coordination
 * happens entirely through row locks in the database.
 */
export function newPool(
  max = Number(process.env.PG_POOL_MAX ?? 5),
  label = "runtime",
): pg.Pool {
  const url = getDatabaseUrl();
  if (isTestContext) {
    assertSafeDisposableDatabase(url, "test database connection");
  }
  return attachPoolErrorListener(new pg.Pool({ connectionString: url, max }), label);
}

export function newDirectPool(max = 2, label = "direct"): pg.Pool {
  const url = getDirectDatabaseUrl();
  if (isTestContext) {
    assertSafeDisposableDatabase(url, "test database connection");
  }
  return attachPoolErrorListener(new pg.Pool({ connectionString: url, max }), label);
}

export type Db = pg.Pool;
