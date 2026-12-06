# Latchline Operations Runbook

## 1. Database Migrations

Apply forward-only migrations before starting or upgrading API, worker, or sweeper processes:

```bash
npm run db:migrate
```

- Migrations live in `db/migrations/*.sql` and are executed statement-by-statement in sorted filename order by [db/migrate.ts](../db/migrate.ts).
- All migrations are written idempotently (`IF EXISTS`, `IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS`).
- Application entrypoints (`api`, `worker`, `sweeper`) do **not** auto-run migrations on startup, avoiding concurrent DDL races across scaled instances.

## 2. Starting and Stopping Services

- **API server**: `npm run api` (`tsx src/api/main.ts`)
- **Worker process(es)**: `npm run worker` (`tsx src/worker-main.ts`) — safe to run multiple replicas; coordination uses PostgreSQL row locks.
- **Sweeper process**: `npm run sweeper` (`tsx src/sweeper-main.ts`) — run at least one sweeper instance to reclaim expired leases and advance stalled fan-ins.

All three entrypoints handle `SIGINT` and `SIGTERM` gracefully:
- `api` closes the HTTP server and ends the PG pool.
- `worker` aborts `runWorkerLoop`, drains in-flight batch work, and closes the PG pool.
- `sweeper` stops the sweep timer and closes the PG pool.

## 3. Health Checks

- `GET /api/health` (public, no session required) runs `SELECT 1` against PostgreSQL:
  - Returns `200` with `{ ok: true, db: true, time }` when healthy.
  - Returns `503` with `{ ok: false, db: false, time }` when the database is unreachable.

## 4. Worker Process Monitoring

- `GET /api/stats` (authenticated) returns `activeWorkers`: distinct `claimed_by` values for `claimed`/`running` steps with unexpired leases.
- The web UI topbar displays active worker counts derived from `/api/stats`.
- Sweeper logs reclaimed and dead-lettered counts whenever `reclaimed > 0 || deadLettered > 0`.

## 5. Failed-Run Investigation & Retry

1. In the web UI (or `GET /api/runs/:id`), inspect the run header error banner and click **Inspect step** (or click the failed node in the DAG) to open the Step Inspector Drawer.
2. Review the `Error`, `Input`, `Output`, and `Metadata` tabs, plus the grouped `Event Timeline` for prior attempts and worker assignments.
3. For `failed` runs, operators can trigger **Retry** (`POST /api/runs/:id/retry`), which atomically reopens the run and enqueues a new `attempt_number = max + 1` while retaining prior failed attempts in history.

## 6. Database Backup & Recovery Considerations

- All durable state resides in PostgreSQL (`workflow_runs`, `step_executions`, `step_execution_events`, `side_effects`, `agent_traces`, `agent_tool_ledger`).
- Use your managed PostgreSQL provider's point-in-time recovery (PITR) or logical `pg_dump` backups before running schema migrations.
- If a worker process crashes mid-job, no manual intervention is required: once `lease_expires_at < now()`, the sweeper's `reclaim_expired()` requeues the job with backoff.

## 7. Common Startup & Connection Failures

| Symptom | Likely Cause | Resolution |
|---|---|---|
| `DATABASE_URL environment variable is required in production` | `NODE_ENV=production` without `DATABASE_URL` | Set `DATABASE_URL` in the service environment. |
| `SESSION_SECRET environment variable is required in production` | `NODE_ENV=production` without `SESSION_SECRET` | Generate a 32-byte hex secret and set `SESSION_SECRET`. |
| `CORS_ORIGIN environment variable is required in production` or wildcard error | Missing `CORS_ORIGIN` or `*` used | Set `CORS_ORIGIN` to explicit frontend origin(s), e.g., `https://your-app.vercel.app`. |
| `GET /api/health` returns `503` | PostgreSQL down, wrong `DATABASE_URL`, or missing `?sslmode=require` on Neon | Verify DB reachability and TLS query parameters. |
| Browser SSE or API calls fail with CORS errors | Origin mismatch or trailing slash in `CORS_ORIGIN` | Match exact `https://host` origin (no trailing slash). |

## 8. Not Yet Implemented

The following operational features are **not** currently built into Latchline:
- Built-in Prometheus/OpenTelemetry metrics endpoint (`/metrics`).
- Structured JSON log aggregation formatter (logs are plain stdout lines).
- Dedicated admin authentication / multi-user RBAC (uses anonymous signed session tokens).
- Built-in recurring cron workflow scheduler.
