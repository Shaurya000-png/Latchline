# Latchline Deployment Architecture & Readiness

Target hosting topology:

| Component | Provider | Entrypoint / Build |
|---|---|---|
| Frontend | Vercel | `web/` (`npm run build` → `dist/`) |
| HTTP API + SSE | Render (Web Service) | `npm run api` (`tsx src/api/main.ts`) |
| Background Worker(s) | Render (Background Worker) | `npm run worker` (`tsx src/worker-main.ts`) |
| Sweeper | Render (Background Worker) | `npm run sweeper` (`tsx src/sweeper-main.ts`) |
| PostgreSQL | Neon | Managed PostgreSQL 16+ |

---

## A. Vercel Frontend

- **Root Directory**: `web`
- **Framework Preset**: Vite
- **Build Command**: `npm run build` (runs `tsc -b && vite build`)
- **Output Directory**: `dist`
- **Production Branch**: `master` (or `main` if renamed)
- **Required Environment Variables**:
  - `VITE_API_BASE_URL`: Public URL of the Render API service (e.g., `https://latchline-api.onrender.com`, without a trailing slash).
- **Preview Deployments & CORS**: Vercel preview deployments generate dynamic `https://*.vercel.app` origins. Add any preview origin explicitly to `CORS_ORIGIN` on the Render API (wildcards such as `*` are rejected in production).
- **SPA Routing**: Latchline's React frontend manages view selection in `App.tsx` state rather than path-based client routes, so no custom `vercel.json` rewrite rules are required.

---

## B. Render API (Web Service)

- **Service Type**: Web Service
- **Root Directory**: `.` (repository root)
- **Build Command**: `npm ci --include=dev` (ensures `tsx` is installed when `NODE_ENV=production`)
- **Start Command**: `npm run api`
- **Port Binding**: `src/api/main.ts` reads `process.env.PORT` (default `3001`) and calls `server.listen(port)` without binding to `localhost`, which binds cleanly to Render's runtime port.
- **Health Check Path**: `/api/health`
- **Required Environment Variables**:
  - `NODE_ENV=production`
  - `DATABASE_URL=<neon-connection-string-with-sslmode=require>`
  - `SESSION_SECRET=<64-hex-char-random-secret>`
  - `CORS_ORIGIN=https://<your-vercel-domain>`
  - `TRUST_PROXY=true`
  - `PG_POOL_MAX=5`

---

## C. Render Worker (Background Worker)

- **Service Type**: Background Worker (does **not** open an HTTP port or start an API server)
- **Build Command**: `npm ci --include=dev` (ensures `tsx` is installed when `NODE_ENV=production`)
- **Start Command**: `npm run worker` (`tsx src/worker-main.ts`)
- **Scaling**: Safe to run multiple worker instances; `claim_jobs()` uses PostgreSQL `FOR UPDATE OF q SKIP LOCKED`.
- **Required Environment Variables**:
  - `NODE_ENV=production`
  - `DATABASE_URL=<neon-connection-string-with-sslmode=require>`
  - `PG_POOL_MAX=5`
  - Optional tuning: `WORKER_BATCH_SIZE=8`, `WORKER_LEASE_SECONDS=60`, `WORKER_HEARTBEAT_MS=15000`, `WORKER_POLL_MS=250`, `WORKER_MAX_RETRIES=3`

---

## D. Render Sweeper (Background Worker)

- **Service Type**: Background Worker (independent of API and workers)
- **Build Command**: `npm ci --include=dev` (ensures `tsx` is installed when `NODE_ENV=production`)
- **Start Command**: `npm run sweeper` (`tsx src/sweeper-main.ts`)
- **Required Environment Variables**:
  - `NODE_ENV=production`
  - `DATABASE_URL=<neon-connection-string-with-sslmode=require>`
  - `PG_POOL_MAX=5`
  - Optional tuning: `SWEEP_INTERVAL_MS=1500`, `SWEEP_BACKOFF_SECONDS=2`, `SWEEP_INLINE_STALE_SECONDS=30`

---

## E. Neon PostgreSQL

- **TLS**: Always append `?sslmode=require` (or `sslmode=verify-full`) to `DATABASE_URL`.
- **Connection Pooling**: Each Node.js process defaults to `PG_POOL_MAX=5`. Keep total connections (`API + Workers + Sweeper`) within your Neon compute connection limit.
- **Direct vs Pooled Endpoint**: Use Neon's **direct** connection string when running `npm run db:reset` or `npm run db:migrate` (especially for DDL such as `DROP INDEX CONCURRENTLY`), and either direct or transaction/session-compatible pooling at runtime (note: `worker-auth` and `retryRun` use standard multi-statement transactions and `FOR SHARE` / `FOR UPDATE` row locks, which require session-level transaction semantics).
- **Backups**: Enable Neon PITR / branching before applying schema migrations.

---

## F. Database Migration Strategy

Application entrypoints (`api`, `worker`, `sweeper`) intentionally do **not** run migrations on startup so scaled instances never race on DDL.

Never configure `db:reset` or automatic migrations in `render.yaml`. When a schema upgrade is genuinely required, run migrations **once** from a trusted operator shell using Neon's direct (`DATABASE_URL_UNPOOLED`) endpoint before restarting services:

```bash
DATABASE_URL_UNPOOLED="<neon-direct-url>" npm run db:migrate
```

---

## G. Render Blueprint Deployment Runbook (`render.yaml` — ₹0/month Free Tier)

1. **Connect GitHub to Render**: In the Render Dashboard, authorize the `Shaurya000-png/Latchline` repository (`main` branch).
2. **Import the Blueprint**: Choose **New → Blueprint** and select `render.yaml` at the repository root.
3. **Review the Two Free Services**:
   - `latchline-backend` (`type: web`, `runtime: node`, `region: singapore`, `plan: free`): runs API + Worker + Sweeper via `npm run start:combined` (`src/combined-main.ts`), with `PG_POOL_MAX=3` (max 3 connections per child process) and `healthCheckPath: /api/health`.
   - `latchline-web` (`type: web`, `runtime: static`): builds `web/` (`npm --prefix web ci && npm --prefix web run build`) and publishes `web/dist`.
   - Confirm `autoDeployTrigger: "off"` is set on both services.
4. **Enter Environment Variables**:
   - On `latchline-backend`, paste Neon's **pooled** connection string as `DATABASE_URL` (`sync: false`; do **not** add `DATABASE_URL_UNPOOLED` to runtime services).
   - `SESSION_SECRET` is auto-generated (`generateValue: true`), `TRUST_PROXY` is `"true"`, and `CORS_ORIGIN` (`sync: false`) can temporarily be set to a placeholder `https://` origin until `latchline-web`'s exact `.onrender.com` URL is known.
5. **Deploy the Backend First**: Trigger a manual deploy for `latchline-backend` and note its `https://<backend>.onrender.com` URL.
6. **One-Time Migrations (Only When Needed)**: `latchline-prod` (`production` branch) already has its initial schema and migrations `001`–`003` applied. Only run `npm run db:migrate` with `DATABASE_URL_UNPOOLED` when future migrations are added.
7. **Check Logs & Health**: Confirm `[latchline-supervisor] started api/worker/sweeper`, `[latchline-api] listening...`, `[latchline-worker] ... online`, and `[latchline-sweeper] online...`, then request `https://<backend>.onrender.com/api/health` (`200 OK`, `{"ok":true,"db":true,...}`).
8. **Deploy the Static Site & Finalize CORS**:
   - On `latchline-web`, set `VITE_API_BASE_URL` to `https://<backend>.onrender.com` (no trailing slash) and trigger a manual deploy.
   - Copy `latchline-web`'s exact origin (`https://<frontend>.onrender.com`, no trailing slash) into `CORS_ORIGIN` on `latchline-backend` and redeploy `latchline-backend`.
9. **Free-Tier Sleep & Recovery Behaviour**:
   - Render Free Web Services spin down after 15 minutes without HTTP traffic (pausing background workers while asleep). On wake-up, `sweeper` (`reclaim_expired()` + `finalizerSweep()`) automatically reclaims expired leases and `worker` resumes without duplicate side effects.
10. **Troubleshooting & Rollback**:
    - **Missing `tsx` at boot**: Confirm `Build Command` is `npm ci --include=dev`.
    - **CORS errors in browser**: Confirm `CORS_ORIGIN` matches `latchline-web`'s exact `https://` origin without trailing slashes or `*`.
    - **Rollback**: Use Render's **Deploy → Rollback to previous deploy**; never run `db:reset` against production.

---

## Production Configuration Audit

| # | Area | Status | Notes |
|---|---|---|---|
| 1 | `SESSION_SECRET` | **Requires manual configuration** | Production fails fast if unset (`src/api/session.ts`). Generate a 32-byte hex secret per environment. |
| 2 | CORS origin allowlisting | **Requires manual configuration** | Production fails fast if `CORS_ORIGIN` is unset or `*` (`src/api/server.ts`). Set exact Vercel origin(s). |
| 3 | Database connection pooling | **Ready** | Configurable via `PG_POOL_MAX` (default `5` per process). |
| 4 | Rate limiting | **Ready** (in-memory) | Enforced per-IP/session (`429` + `Retry-After`). Set `TRUST_PROXY=true` behind Render. In-memory limits are per API instance. |
| 5 | API security headers | **Ready** | Sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`. |
| 6 | Error response sanitization | **Ready** | `redactSecrets()` strips DB credentials from logs and returns generic 500 messages. |
| 7 | Authentication & owner isolation | **Ready** | Signed HMAC-SHA256 anonymous session tokens; all run queries/mutations/SSE are scoped by `owner_id`. |
| 8 | SSE connection limits & cleanup | **Ready** | Caps at 5 streams/session and 100 global; cleans up timers/counters on `req`/`res` close. |
| 9 | Worker graceful shutdown | **Ready** | `SIGINT`/`SIGTERM` aborts polling, drains in-flight batch, and closes PG pool. |
| 10 | Worker lease & heartbeat config | **Ready** | Validated on startup by `workerConfigFromEnv()`. |
| 11 | Database migration startup | **Ready** | Decoupled from app startup; executed via single controlled `npm run db:migrate`. |
| 12 | Production startup validation | **Requires manual configuration** | `src/api/main.ts` fails fast on `DATABASE_URL`, `SESSION_SECRET`, and `CORS_ORIGIN`. `src/worker-main.ts` and `src/sweeper-main.ts` also fail fast on missing `DATABASE_URL` because `newPool()` calls `getDatabaseUrl()` synchronously at startup. |
