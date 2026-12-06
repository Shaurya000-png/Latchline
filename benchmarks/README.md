# Latchline Benchmarks

Reproducible throughput and latency benchmark harness for Latchline and its upstream foundation (`ltg220/durable-workflow-engine`).

## Workload

Each workflow (`prepare -> crunch(4 items) -> summarize`) exercises the full durable execution path without artificial `sleep()` delays:

1. `prepare` (`task`): generates 4 items (`bench_make_items`).
2. `crunch` (`for_each`): fans out 4 `for_each_iteration` jobs onto the `step_executions` queue.
3. Workers claim jobs via `claim_jobs` (`FOR UPDATE SKIP LOCKED`), record idempotent side effects (`ctx.effect()` -> `side_effects`), and trigger `runContinuation`.
4. `summarize` (`task`): aggregates fan-out outputs and completes the run (`status = 'completed'`).

## Primary Metric

$$\text{Completed Workflows / sec} = \frac{\text{Successful workflows completed}}{\text{Total benchmark wall-clock duration (s)}}$$

Only workflows reaching `status = 'completed'` are counted.

## Running

```powershell
# Start isolated local PostgreSQL
npm run db:up

# Benchmark current repository (1,000 workflows, 1 warmup + 5 measured trials)
npx tsx benchmarks/run.ts --label optimized-final --workflows 1000 --trials 5 --warmup 1
```

Results are written as JSON to `benchmarks/results/<label>.json`.
