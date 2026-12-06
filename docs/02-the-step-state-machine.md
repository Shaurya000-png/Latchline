# The step state machine

Every step execution is a row moving through a small, explicit set of statuses.
This is the heartbeat of the engine: claims, leases, retries, fan-ins, and
cancellation are all just transitions on this machine — each one an atomic,
guarded compare-and-set.

```
  (insert) ──▶ queued ──claim──▶ claimed ──start──▶ running
                 ▲                  │                  │
                 │                  │                  ├──▶ succeeded          (terminal)
                 │                  │                  ├──▶ failed             (terminal)
                 │                  │                  ├──▶ skipped            (terminal)
                 │                  │                  ├──▶ cancelled          (terminal)
                 │                  │                  ├──▶ dead_letter        (terminal)
                 │                  │                  │
                 │                  │                  ├──▶ awaiting_approval ──approve──▶ succeeded / failed
                 │                  │                  └──▶ awaiting_children ──fan-in──▶ succeeded / failed
                 │                  │
                 ├──── lease expired (reclaim sweep, retries left) ◀──┘
                 └──── transient failure (worker retry, backoff)
```

## Why `awaiting_children` is its own word

A fan-out parent does no work while its children run — but early production
versions parked it at `running`, sharing a status with steps that were
*actually executing*. Every consumer then needed a workaround predicate
(`step_type <> ...`) to tell the two apart: the claim RPC, the stall detector,
the concurrency caps. Giving "parked parent" its own status deleted every one
of those hacks in the same change —
[Failure Museum #13](06-failure-museum.md#13-two-parents-in-one-trench-coat).

Two step families in this repo park there: `for_each` (N children on the
worker queue) and `agent` (one child — the agent itself). Both are **pure
parks**: the parent enqueues children, writes a state marker into `metadata`,
parks, and returns. The fan-in ([04](04-fan-out-fan-in-and-recovery.md))
finalizes it later.

## Append-only attempts

The retry rule everything downstream depends on:

> A retried step writes a **brand-new row** at `attempt_number = N+1`. The
> engine never updates a row in place across attempts. Old attempts stay,
> forever, as the audit trail.

That rule exists because the in-place version shipped first and destroyed the
evidence for every retried step —
[Failure Museum #4](06-failure-museum.md#4-the-retry-that-erased-history).
It's why the natural key has five columns:

```sql
unique (run_id, step_id, iteration_index, attempt_number, step_type)
```

- `iteration_index` — fan-out children share the parent's `step_id` and differ
  by index;
- `attempt_number` — appends, never overwrites;
- `step_type` — load-bearing and easy to miss: a fan-out **parent** and its
  **first child** share `(step_id, iteration 0)`. Only `step_type` separates
  them. Any dedup or grouping that drops it silently corrupts.

Two retry layers exist, and each row gets exactly one:

| Layer | Who | Mechanism |
|---|---|---|
| Queue retry | the worker | **same row** back to `queued`, `retries+1`, exponential backoff via `available_after` |
| Run-level retry | a human ([`retryRun`](../src/resume.ts)) | **new attempt rows** for the chosen step and all transitive dependents; old rows preserved |

Never both on one row — double-retry multiplies attempts unpredictably.

## Collapsing attempts: status priority, not MAX()

Because attempts append, "the current state of step X" is a **derived view**.
The collapse orders by status priority first, attempt number second:

```
running/claimed > awaiting_children > awaiting_approval > queued
  > succeeded > failed/dead_letter > skipped > cancelled
```

The canonical counter-example to `MAX(attempt_number)`: attempt 1 `succeeded`,
attempt 2 (a redundant retry) `cancelled` by an operator. MAX says the step is
cancelled; the truth is it succeeded. Priority collapse gets it right.

One deliberate placement: `queued` outranks `succeeded`, because the only
writers of parent-grain queued rows are run-level retry and stale-reclaim —
both of which *mean* "re-run this step." An explicit re-enqueue supersedes an
old success.

The collapse lives in exactly one exported function —
[`pickCurrentAttempts` in `state.ts`](../src/state.ts) — used by the engine,
the demos, and the tests. In production this function existed in two runtimes
(backend and frontend) as byte-mirrored copies with a shared test, after three
reviewers converged on the ordering. Inline one ad-hoc version and it will
diverge; it's the kind of logic that looks trivially rewritable and isn't.

## Guarded writes: the idempotency mechanism

Every transition in the codebase carries its expected prior state:

```sql
update step_executions set status = 'succeeded', ...
 where id = $1 and claimed_by = $2 and status = 'running'
```

Zero rows updated is not an error — it is the system telling this process it
lost a race (a reclaim took the row, a cancel cascaded through, another
orchestrator won the takeover), and the correct response is always to walk
away. The engine's re-entrancy is nothing more than this discipline applied
uniformly: **compare-and-set everywhere, no unconditional writes, losers defer.**

The run state machine gets the same treatment through a single chokepoint
([`updateRunState`](../src/state.ts)), with a structural test
([`chokepoint.test.ts`](../test/chokepoint.test.ts)) failing the build if any
other file writes `workflow_runs`. A cancelled run stays cancelled because
every other transition *guards on not-cancelled* — nothing can resurrect it,
not because everyone is careful, but because the write shape forbids it.

**One honest asterisk (found by independent review):** worker rows carry full
fencing — `claimed_by` + status — so a zombie worker's writes provably die.
**Inline rows guard on status alone**, and status values can recur: if a slow
inline handler outlives the stale-reclaim window, its row can be requeued
*and* taken over (back to `running`), and the original executor's terminal
write then matches the new incarnation's status (an ABA). The engine tolerates
this deliberately rather than fencing it: inline handlers are deterministic
and effects are idempotency-keyed, so a double execution converges to the same
state — "at-least-once with deterministic convergence" rather than strict CAS.
The worker path, where the work is arbitrary, is where the full ownership
token lives. If you build on this pattern with *non*-deterministic inline
handlers, add a fencing token (a per-takeover generation stamped into the
guard) — or keep such work on the worker queue, which is what it's for.
