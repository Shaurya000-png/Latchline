# Latchline Chaos Testing & 40/40 Recovery Report

## Architecture & Reused Infrastructure

- **Worker Supervisor (`demo/supervisor.ts`, `demo/worker-main.ts`):** Spawns real OS child processes and injects abrupt termination (`w.proc.kill("SIGKILL")`, which invokes `TerminateProcess` on Windows and `SIGKILL` on POSIX).
- **Queue & Sweeps (`db/schema.sql`, `src/worker.ts`, `src/sweeps.ts`):** `claim_jobs` (`FOR UPDATE SKIP LOCKED`), time-boxed leases (`WORKER_LEASE_SECONDS=4`), periodic heartbeats (`1200ms`), and `reclaim_expired` + `finalizerSweep` (`400ms`).
- **Idempotent Effects (`src/task-registry.ts`, `demo/tasks.ts`):** `process_item` records `ctx.effect()` first (`ON CONFLICT (idempotency_key) DO NOTHING`) before sleeping `350–710ms`, ensuring crashes strand jobs whose effects already exist.
- **Dashboard Data Contract (`benchmarks/chaos/types.ts`):** Exports `ChaosBenchmarkReport`, `ChaosTrialResult`, `StaleWorkerFencingResult`, `FailureEvent`, and `InvariantCheck` for future Failure Lab UI integration.

## Running

```powershell
npm run db:up
npx tsx benchmarks/chaos/run.ts
```

## Platform Note on Stale-Worker Fencing

Windows does not support POSIX `SIGSTOP`/`SIGCONT` process suspension. Therefore, in addition to 4 real abrupt worker terminations (`TerminateProcess`) per trial, `benchmarks/chaos/run.ts` and `test/integration.test.ts` execute a deterministic PostgreSQL-backed zombie-worker fencing test verifying that a worker whose lease expired and was reclaimed by a replacement worker is rejected on both lease heartbeat renewal and terminal completion (`rowCount === 0`).
