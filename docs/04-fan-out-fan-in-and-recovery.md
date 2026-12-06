# Fan-out, fan-in, and the recovery fabric

## Two kinds of parallelism, kept distinct

**DAG levels** parallelize *different* steps: a topological sort
([`dag.ts`](../src/dag.ts)) peels the plan into levels; everything in a level
runs concurrently; the run advances level by level.

**Fan-out** parallelizes *one* step across N items: `for_each` explodes into N
child rows on the worker queue. This is what keeps any single unit of work
small — 150 items as one step is a wall-clock bomb (and on serverless, a
platform-timeout bomb); as 150 children it's 150 small, individually
retryable, individually recoverable jobs.

```mermaid
sequenceDiagram
    participant EX as orchestrator (advance)
    participant DB as Postgres
    participant WK as worker pool
    EX->>DB: INSERT N children (queued) — idempotent, natural-key ON CONFLICT
    EX->>DB: parent -> awaiting_children + state marker, run -> continuing
    Note over EX: orchestrator EXITS. Nothing waits in memory.
    loop until children drain
        WK->>DB: claim_jobs (SKIP LOCKED, leased)
        WK->>WK: execute item (idempotent effects)
        WK->>DB: child -> succeeded / queued(retry) / dead_letter
        WK->>DB: last child? -> fan-in
    end
    WK->>DB: aggregate children -> parent output, parent -> succeeded
    WK->>EX: advance() — walk resumes past the parent
```

The parent is a **pure park**: insert children, write a marker, park at
`awaiting_children`, return. It executes nothing and waits on nothing — no
process holds the fan-out open. One edge case is easy to miss and handled
explicitly: an **empty fan-out completes immediately** instead of parking,
because a parent with zero children has no fan-in to wake it, ever.

## Fan-in: called twice, racing, on purpose

The fan-in ([`continuation.ts`](../src/continuation.ts)) aggregates terminal
children into the parent's output, finalizes the parent, and re-enters
`advance()`. It is invoked from **two places**:

1. **The worker, after each job it terminalizes** — the fast path. Fire-and-
   forget; allowed to be lost (a worker can die one instruction after its last
   child commits).
2. **The finalizer sweep, on a timer** — the correctness path. Finds parked
   parents whose children are all terminal and drives the same fan-in.

Both may fire concurrently; both may fire early. Safety is structural, not
coordinated: a fan-in with pending children no-ops; the parent finalize is a
guarded compare-and-set on `awaiting_children` (one racer wins, the loser
writes zero rows); and `advance()` is re-entrant, so both racers calling it is
harmless. **Over-calling is free; under-calling is what kills you** — the
production ancestor deleted "redundant" reconciliation once and paid
immediately ([Failure Museum #7](06-failure-museum.md#7-the-safety-net-we-deleted)).

## The recovery fabric

Every fast path in the engine is allowed to fail, because a specific timer
notices each kind of loss ([`sweeps.ts`](../src/sweeps.ts)):

| Loss | Noticed by | Repair |
|---|---|---|
| Worker died mid-job | reclaim sweep (lease expiry) | requeue with backoff, or dead-letter |
| Orchestrator died mid-inline-step | reclaim sweep (stale `running`, no lease) | requeue; next `advance()` takes over |
| Fan-in poke lost | finalizer sweep | drive the fan-in from state |
| Advance lost after fan-in | finalizer sweep | re-advance stalled runs with nothing in flight |

The system is eventually consistent **even if every in-process poke is
dropped**; the pokes only buy latency. In production the timers are `pg_cron`
jobs — the timers live inside the database too, and survive application
deploys. This repo runs them as intervals in the demo driver so you can watch
them work.

## The plan snapshot: a run owns its plan

`startRun` validates the DAG, then snapshots the **entire plan** onto the run
row. Every later read — every advance, every fan-in, every retry — resolves
steps *from the run*, never from a definitions table.

This is [Failure Museum #2](06-failure-museum.md#2-the-run-that-mutated-mid-flight)
made structural: definitions edited mid-run used to reshape live runs into
silent hybrids of two versions. The snapshot buys three properties worth
stating plainly:

- an in-flight run is **immune to definition edits**;
- retry replays the **original** plan — "run the fixed version" is a *new run*,
  by design, not a mutation of the old one;
- the snapshot freezes the plan, **not the code**: deploys still change what a
  step *does* mid-run. Contract changes therefore drain in-flight runs before
  removing old input shapes — and with approval parks in the plan, that drain
  window is unbounded.

## Parks and human re-entry

An `approval` step returns `paused`; the wrapper parks step and run at
`awaiting_approval`, and every process exits. The run can sit for a week —
it's a row, it costs nothing, nothing polls. [`resumeApproval`](../src/resume.ts)
mirrors the human decision into the step row and re-enters `advance()` from
durable state as if no time had passed. Run-level [`retryRun`](../src/resume.ts)
re-enters the same way after writing fresh attempt rows for the failed step and
its transitive dependents.

Every path re-enters through the same front door — `advance()` — and nothing
bypasses the run state machine. One entry point is what makes "the engine can
be killed anywhere" checkable: there is exactly one function whose re-entry has
to be right.

## Cancellation: one write, a trigger, and guards

`cancelRun` flips the run row; a database trigger cascades `cancelled` onto
every non-terminal step row; workers discover it when their guarded terminal
writes match zero rows. Nobody asks a process to stop — the truth changes, and
every process's next write against the truth quietly fails. The run-state
guards then keep the corpse still: every non-cancel transition guards on
not-cancelled, so a straggler advance can't resurrect the run.
