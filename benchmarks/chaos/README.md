# Latchline 40/40 Distributed Chaos Benchmark

Dedicated, repeatable chaos benchmark proving **40/40 workflow recovery** across **3 independent trials (120 workflows total)** under real worker process termination and PostgreSQL lease reclamation.

## What It Tests

- **Real Worker Process Crashes:** Spawns 4 independent child worker processes (`demo/worker-main.ts`) and terminates active owners mid-job (`TerminateProcess` on Windows, `SIGKILL` on POSIX) at staggered progress thresholds (`15, 40, 70, 95` side effects), verifying stranded rows in Postgres before spawning replacement workers.
- **Stale-Worker Fencing:** Exercises a deterministic zombie-worker scenario (`1s` lease expiry -> reclaim -> replacement completion -> stale heartbeat & completion rejected with `0` rows).
- **Idempotency & Invariants:** Verifies `40/40` `completed` workflows, `0` stranded/failed tasks, `120/120` expected `side_effects` keys (`0` missing, `0` duplicate), and event-history replay consistency.

## Running

```powershell
npm run db:up
npx tsx benchmarks/chaos/run.ts
```

Results are written to [benchmarks/chaos/results/chaos-40x3.json](results/chaos-40x3.json).
