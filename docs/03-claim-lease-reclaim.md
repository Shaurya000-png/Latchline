# Claim, lease, reclaim — a durable queue in three SQL statements

No Redis, no broker, no Celery, no Temporal. Postgres row locks are the
coordination layer, a timestamp column is the failure detector, and a timer is
the recovery path. This trio is the minimum viable durable queue, and it is
sufficient for a production system.

## 1. The claim — `FOR UPDATE SKIP LOCKED`

```sql
update step_executions se
set status = 'claimed', claimed_by = p_worker_id,
    lease_expires_at = now() + make_interval(secs => p_lease_seconds)
where se.id in (
  select id from step_executions
  where status = 'queued' and available_after <= now()
    and step_type in ('for_each_iteration','agent_run')
  order by created_at
  limit p_batch_size
  for update skip locked
)
returning se.*;
```

([`claim_jobs` in `schema.sql`](../db/schema.sql))

One statement, three guarantees:

- **Atomic**: selecting and flipping happen in one transaction; there is no
  observe-then-act window.
- **Contention-free**: two workers racing the same rows don't block or
  conflict — `SKIP LOCKED` hands each racer different rows. Add workers, get
  throughput, change nothing.
- **Time-boxed**: ownership is stamped with an expiry the moment it's granted.
  Every claim carries its own tombstone; a worker that dies has *already
  scheduled* its recovery.

This is a SQL function rather than client-side query-builder calls for a
reason paid for in production: the API layer between app and database compiled
an "update-where-filtering-on-the-SET-column" claim into a shape that failed at
runtime — and hermetic mocks were green the whole time
([Failure Museum #8](06-failure-museum.md#8-the-update-that-couldnt-see-its-own-column)).
Atomic operations belong in the database's own language.

## 2. The lease — ownership that expires

A claimed row is owned for `lease_seconds`. While working, the worker
heartbeats:

```sql
update step_executions
set lease_expires_at = now() + make_interval(secs => $3)
where id = $1 and claimed_by = $2 and status in ('claimed','running')
```

The `claimed_by = $2` guard is the detail that matters: if the row was
reclaimed out from under a stalled worker, that worker's next heartbeat matches
**zero rows**. The zombie doesn't fight the new owner — it discovers it's a
zombie and its writes stop counting. The same guard shape protects the terminal
write: a worker that finishes a job it no longer owns gets `rowCount 0` and
discards its result.

## 3. The reclaim — recovery is a timer, not a protocol

([`reclaim_expired`](../db/schema.sql), driven by the sweep in
[`sweeps.ts`](../src/sweeps.ts).) On each tick: rows whose lease expired are
either requeued — `retries+1`, exponential backoff via `available_after` — or
**dead-lettered** when retries are exhausted. Dead letters are terminal by
design: they mark work that failed persistently and needs a human or a
run-level retry, and they stop a poison job from burning the pool forever.

There is no failure-detection protocol, no gossip, no pings. A dead worker is
simply a row whose timestamp went stale. The chaos demo
([`chaos.ts`](../demo/chaos.ts)) SIGKILLs workers specifically to exercise this
path — kill, lease expiry, requeue, re-execution by a fresh worker, run
completes.

## The honest part: this is at-least-once

A queue with leases delivers **at-least-once execution**, full stop. The
unavoidable window: a worker completes the work, then dies *before its terminal
write commits*. The lease expires; the job re-runs; the work happens twice.

No amount of cleverness on the queue side removes this window — "exactly-once
execution" from a queue is a marketing claim, not a property. What you can
have is **exactly-once side effects**, purchased at the effect boundary with
idempotency keys:

```sql
insert into side_effects (idempotency_key, ...)
values ('run:step:iteration', ...)
on conflict (idempotency_key) do nothing
```

([`task-registry.ts`](../src/task-registry.ts).) The key excludes
`attempt_number` — that's the entire trick. Re-execution of the same logical
work, on any attempt, by any worker, collides with the first execution's key
and no-ops. The chaos demo's final assertion — 24 items, workers killed four
times, **exactly 24 effect rows** — is this pattern working under fire.

For effects that leave your database (emails, external APIs), the same shape
applies with the provider's idempotency mechanism; the ledger row then records
that the effect was attempted, and the provider dedupes.

## Tuning, and what the numbers trade

| Knob | This repo's chaos setting | The trade |
|---|---|---|
| `lease_seconds` | 4–5s | Recovery latency after a death vs. false reclaims of slow-but-alive work. Production: minutes, with heartbeats at 1/6th the lease. |
| heartbeat | ~1/3 of lease | Renewal margin vs. write traffic. |
| batch size | 2 | In-flight exposure per worker death vs. claim round-trips. |
| backoff | 0.5s × 2^retries | Retry pressure vs. time-to-recovery. A production version also honors server `Retry-After` hints, capped. |
| max retries | 3–8 | Persistence vs. poison-job containment. |

All of it lives in per-process config objects
([`worker.ts`](../src/worker.ts)), overridable by environment — the chaos
demos crank the timers down so you can watch a death-and-recovery cycle in
seconds instead of minutes.
