# Latchline Performance & Benchmark Report

## Methodology & Environment

- **Workload:** `prepare -> crunch(4 items) -> summarize` (`1,000` workflows per trial, `1` warm-up + `5` measured trials, `16` concurrent submitters, `4` workers with `batchSize=8`, `pollMs=20` only on empty queue, `sweepMs=250`, `poolMax=5`).
- **Environment:** Windows 11 (`win32 10.0.26300 x64`, 12-core `12th Gen Intel(R) Core(TM) i5-12450H`), Node.js `v24.14.1`, TypeScript `^5.7.2`, PostgreSQL `16.16` (Docker `postgres:16-alpine`).
- **Baseline:** `ltg220/durable-workflow-engine` at commit `948f9f37df37c822eabdd2c078acb021d6514c52`.

## Controlled Comparison (Median of 5 Measured Trials, `batch=8`, `poolMax=5`)

| Implementation | Median Throughput | Median p50 Latency | Median p95 Latency | Notes |
|---|---:|---:|---:|---|
| Original Foundation (`948f9f37`, `baseline-batch8`) | **79.10 wf/s** | 4,573.43 ms | 6,818.64 ms | Sequential batch loop, N-insert `for_each`, N+1 `finalizerSweep` |
| Latchline Focused Optimization (`optimized-batch8`) | **170.80 wf/s** | 559.88 ms | 843.97 ms | **`+115.93%`** throughput; **8.17x** lower p50 latency |

*(Earlier `batch=4` runs with unconditional 20ms inter-batch sleep: Baseline `93.68 wf/s`, Pre-Optimization Latchline `86.91 wf/s`, Initial Optimization `89.65 wf/s`.)*

## Optimizations Implemented

1. **Worker Batch Default `8` & Validation (`src/worker.ts`, `.env.example`):** Default `WORKER_BATCH_SIZE=8` (bounded `1..100`) while keeping `PG_POOL_MAX=5` (`src/db.ts`).
2. **Redundant Index Cleanup (`db/migrations/002_drop_redundant_indexes.sql`, `db/schema.sql`):** Dropped `idx_step_executions_run_step_attempt` (covered by `uniq_step_execution_natural_key`) and `idx_workflow_runs_created` (superseded by `idx_workflow_runs_owner_created` and `idx_workflow_runs_status_created`) using `DROP INDEX CONCURRENTLY` outside transactions in `db/migrate.ts`.
3. **Engine & Worker Round-Trip Reductions (`src/handlers/for_each.ts`, `db/schema.sql`, `src/worker.ts`, `src/state.ts`, `src/engine.ts`, `src/continuation.ts`, `src/sweeps.ts`):** Batched `unnest()` fan-out inserts, direct `claim_jobs -> 'running'` transition, concurrent `Promise.all` batch execution with last-in-batch `runContinuation()`, `getParentStepRows()`, and set-based `finalizerSweep()`.
4. **Realistic Benchmark Worker Loop (`benchmarks/run.ts`):** Workers only sleep `pollMs` when `claim_jobs` returns 0 rows, matching production `runWorkerLoop` behavior.
