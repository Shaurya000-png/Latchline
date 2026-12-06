# Postgres is the only state store

## The thesis

Most workflow/agent frameworks keep the plan in memory: an object graph, a
state machine instance, a queue in Redis. That's fine until the process dies
mid-run — then the plan, the partial results, and the "where was I" pointer all
evaporate. For one-shot chat, acceptable. For long-running autonomous work —
"process all 1,000 records and file a report" — fatal: an hour of work vanishes
because one worker got recycled.

This engine takes the opposite stance:

> **Postgres is the sole source of truth. There is no in-memory queue, no
> Redis, no framework, no orchestrator service.** Every claim, lease, status
> transition, and audit event is a durable row. A crashed worker loses nothing,
> because its state was never in the worker.

The compute layer is **stateless and disposable**: read current state, advance
it one increment, write it back, die at any line without corrupting anything.
Decide up front where the truth lives. If the truth is in a process, your
durability ceiling is that process's uptime. If it's in a transactional
database, your ceiling is the database's — which is much higher, and someone
else operates it.

```mermaid
flowchart TB
    subgraph Compute["Compute — disposable, stateless"]
      O["orchestrator (advance)"]
      W1["worker"]
      W2["worker"]
      S["sweeps (timers)"]
    end
    subgraph Truth["Postgres — the ONLY truth"]
      R[("workflow_runs")]
      SE[("step_executions<br/>(also the job queue)")]
      EV[("step_execution_events")]
      AT[("agent_traces")]
      FX[("side_effects<br/>(demo scoreboard)")]
    end
    O --> R & SE
    W1 --> SE
    W2 --> SE
    W1 --> AT
    S --> SE & R
    SE --> EV
    classDef truth fill:#388bfd2e,stroke:#388bfd,stroke-width:2px
    classDef compute fill:transparent,stroke:#768390
    classDef apparatus fill:#d299221f,stroke:#d29922,stroke-dasharray:5 4
    class R,SE,EV,AT truth
    class O,W1,W2,S compute
    class FX apparatus
```

*(Diagram convention, repo-wide: blue = durable state, gray = disposable
compute, amber dashed = test apparatus — not part of the engine.)*

## Grains before tables

Each table answers a **different question at a different resolution**. Pick the
grains first; the tables follow. Fold two grains into one table and you either
bloat a generic table with type-specific columns or lose the ability to ask one
of the questions.

| Table | Grain | The question it answers |
|---|---|---|
| `workflow_runs` | run | "What top-level executions ran?" Holds the **plan snapshot** and the run state machine. |
| `step_executions` | step **per attempt** | "What tasks ran, and can I retry them?" The save points — and simultaneously the job queue. |
| `step_execution_events` | transition | "What changed, in order?" Trigger-emitted, append-only, forensic only — never read by the engine. |
| `agent_traces` | agent block | "What did the agent think and do?" The flight recorder; rehydration reads it back. |
| `side_effects` | effect | "Did the work land exactly once?" The idempotency ledger the chaos demo asserts against. |

Authority matters more than existence: for every fact exactly one table is the
truth, and the rest are derived or forensic. The events table can lag or even
lose a write without breaking anything, because nothing authoritative reads it.

## One table is also the queue

There is no separate jobs table. A fan-out child at `status='queued'` **is**
the job; the claim RPC flips it to `claimed` under `FOR UPDATE SKIP LOCKED`.
The production system once ran a separate queue table and retired it: two
tables describing the same work drift, and reconciling them is a job you
invented for yourself. (Details: [03 — claim, lease, reclaim](03-claim-lease-reclaim.md).)

## The claim-check pattern and the size guards

Postgres being the truth does **not** mean stuffing payloads into state rows.
Bulk data (file bytes, big model outputs, per-item detail at scale) passes by
**reference** — a path, a key into a dedicated table — never by value through
run/step rows. This is the claim-check pattern (Enterprise Integration
Patterns, 2003); it's the same choice Temporal, Step Functions, and Airflow
make.

It's enforced, not requested:

- the engine rejects any handler output over the size guard the instant the
  handler returns ([`engine.ts`](../src/engine.ts));
- the schema carries `CHECK (pg_column_size(...) < ...)` constraints as the
  database-level backstop ([`schema.sql`](../db/schema.sql)).

Both exist because the production ancestor of this engine once accumulated step
outputs into one growing JSONB blob and took down the database with it —
[Failure Museum #5](06-failure-museum.md#5-the-step-output-that-took-down-the-database).
The realtime amplification crash
([#3](06-failure-museum.md#3-the-realtime-firehose-that-crashed-the-browser))
is the same lesson from a different direction: bulk payloads in
high-cardinality rows hurt you wherever those rows travel.

## The price, paid honestly

A layered, multi-table model has **seams**: two rows that should agree can
drift (a step says `succeeded`, its run says `running`). A single-table design
cannot have this problem; a layered one can. Three defenses, all present here:

1. **Chokepoints** — every class of write goes through one helper
   ([`state.ts`](../src/state.ts)); nothing else touches the run state machine.
2. **Structural tests** — [`chokepoint.test.ts`](../test/chokepoint.test.ts)
   walks the source tree and fails the build on any bypass. Review scales with
   attention; this scales with `git push`.
3. **Reconciliation timers** — the sweeps ([04](04-fan-out-fan-in-and-recovery.md))
   repair any drift the guards let through.

That trade — seams, mitigated — is vastly better than the alternative failure
mode: "the server restarted and the job is gone."
