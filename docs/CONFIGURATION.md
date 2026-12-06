# Latchline Configuration Reference

All environment variables below are derived directly from `src/`, `db/`, and `web/src/`.

## Backend & Database Variables

| Variable | Used by | Required | Default | Purpose | Secret |
|---|---|---|---|---|---|
| `NODE_ENV` | API, DB | No | `undefined` | When `"production"`, enforces strict startup checks for `DATABASE_URL`, `SESSION_SECRET`, and `CORS_ORIGIN`. | No |
| `DATABASE_URL` | API, Worker, Sweeper, Migrations | **Yes** in production | `postgres://postgres:postgres@localhost:5433/engine` (dev/test only) | PostgreSQL connection string. Include `?sslmode=require` for TLS-enforced hosts such as Neon. | **Yes** |
| `PG_POOL_MAX` | API, Worker, Sweeper | No | `5` | Maximum `pg.Pool` connections per process. | No |
| `SESSION_SECRET` | API | **Yes** in production | Built-in dev fallback (non-production only) | HMAC-SHA256 secret used to sign and verify anonymous session tokens. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. | **Yes** |
| `PORT` | API (`src/api/main.ts`) | No | `3001` | TCP port the HTTP/SSE server listens on. | No |
| `CORS_ORIGIN` | API (`src/api/server.ts`) | **Yes** in production | `http://localhost:5173,http://127.0.0.1:5173` (dev only) | Comma-separated allowlist of origins permitted for CORS (`*` is rejected). | No |
| `TRUST_PROXY` | API (`src/api/server.ts`) | No | `false` | Set to `"true"` behind reverse proxies (e.g., Render) so rate limiting uses `X-Forwarded-For`. | No |
| `WORKER_ID` | Worker | No | `worker-<pid>-<4hex>` | Unique identifier stamped into `claimed_by` on claimed jobs. | No |
| `WORKER_BATCH_SIZE` | Worker | No | `8` | Number of jobs claimed per `claim_jobs()` batch (`1`–`100`). | No |
| `WORKER_LEASE_SECONDS` | Worker | No | `60` (`15` in `.env.example`) | Lease duration in seconds (`1`–`3600`). | No |
| `WORKER_HEARTBEAT_MS` | Worker | No | `15000` (`4000` in `.env.example`) | Heartbeat interval in milliseconds (`100`–`600000`). Should be well below `WORKER_LEASE_SECONDS * 1000`. | No |
| `WORKER_POLL_MS` | Worker | No | `250` | Queue polling interval in milliseconds when idle (`10`–`60000`). | No |
| `WORKER_MAX_RETRIES` | Worker, Sweeper | No | `3` | Maximum queue-level retry attempts before dead-lettering (`0`–`100`). | No |
| `WORKER_BACKOFF_BASE_MS` | Worker | No | `1000` | Exponential retry base delay in milliseconds (`10`–`300000`). | No |
| `SWEEP_INTERVAL_MS` | Sweeper | No | `1500` | Interval in milliseconds between `reclaimSweep` and `finalizerSweep` ticks. | No |
| `SWEEP_BACKOFF_SECONDS` | Sweeper | No | `2` | Base backoff in seconds for reclaimed expired worker leases. | No |
| `SWEEP_INLINE_STALE_SECONDS` | Sweeper | No | `30` | Threshold in seconds before an unleased inline `running` step is considered stale. | No |
| `MAX_FOR_EACH_ITEMS` | Engine (`for_each.ts`) | No | `100` | Maximum items allowed in a `for_each` fan-out step. | No |
| `MAX_STEP_OUTPUT_BYTES` | Engine (`engine.ts`) | No | `200000` | Maximum serialized byte size of a step output before failing with a size-guard error. | No |
| `NO_COLOR` | CLI logging (`paint.ts`) | No | `undefined` | Disables ANSI color output when set. | No |

## Frontend Variables (`web/`)

> [!WARNING]
> Variables prefixed with `VITE_` are statically embedded into the public browser bundle at build time (`vite build`). **Never place secrets in any `VITE_` variable.**

| Variable | Used by | Required | Default | Purpose | Secret |
|---|---|---|---|---|---|
| `VITE_API_BASE_URL` | Frontend (`web/src/api.ts`) | **Yes** for separate-origin hosting (Vercel + Render) | `""` (uses Vite `/api` dev proxy locally) | Base URL of the Latchline HTTP API (e.g., `https://latchline-api.onrender.com`, no trailing slash). | No |

## Built-in Code Defaults (Non-Env)

- **Rate limits** (`src/api/rate-limit.ts`): `sessionPerIp` (20/min), `createRunPerIp` (30/min), `createRunPerSession` (20/min), `mutatePerSession` (60/min), `ssePerIp` (30/min), `ssePerSession` (10/min).
- **SSE limits** (`src/api/server.ts`): `ssePollMs = 300`, `maxSsePerSession = 5`, `maxSseGlobal = 100`.
- **Plan limits** (`src/api/validate-plan.ts`): Max 25 steps per plan, max 100 cumulative fan-out items.
