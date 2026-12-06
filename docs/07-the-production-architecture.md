# The production architecture — a durable workflow engine + AI agent harness, end to end

> **What this is.** The numbered docs in this repo explain the runnable
> miniature. *This* document is the long-form write-up of the **production
> system** the miniature distills: a durable DAG workflow engine (the
> substrate) and the AI agent harness that runs on top of it (autonomous,
> multi-agent, crash-resilient, cost-governed). It began life as the internal
> architecture reference and build guide — written so an engineer who had
> never seen the codebase could learn the general technique — and is published
> here with customer, vendor, and credential specifics removed. The
> mechanisms, numbers, and scar tissue are real.
>
> **Two ways to read it.** As a *system description* (what runs in production
> today), or as a *build guide* (every pattern is stated generally, then
> grounded in the concrete design). Where a concept exists in this repo's
> miniature, it links there; overlap with the numbered docs is intentional —
> same architecture at two scales.

The production platform is an AI document-operations product: customers
upload documents and tabular data, the system extracts and structures the
content, a policy engine checks it against customer-defined rules, an AI
agent answers questions across all of it, and the workflow engine below runs
every long-running job — ingestion, extraction, compliance sweeps, report
generation, and the agents themselves.

---

## Table of contents

**Part I — The workflow engine (the substrate)**
1. [The thesis: Postgres as the only state store](#1-the-thesis-postgres-as-the-only-state-store)
2. [The 10,000-foot view](#2-the-10000-foot-view)
3. [The data model: four grains](#3-the-data-model-four-grains)
4. [State stores and authority](#4-state-stores-and-authority)
5. [The step state machine](#5-the-step-state-machine)
6. [The step lifecycle (wrapper vs. handler)](#6-the-step-lifecycle-wrapper-vs-handler)
7. [The handler registry (pluggability)](#7-the-handler-registry-pluggability)
8. [Parallelism: levels, fan-out, and the worker queue](#8-parallelism-levels-fan-out-and-the-worker-queue)
9. [The worker: claim, lease, heartbeat, retry, reclaim](#9-the-worker-claim-lease-heartbeat-retry-reclaim)
10. [Continuation and resume](#10-continuation-and-resume)
11. [Chokepoints and invariants](#11-chokepoints-and-invariants)
12. [The claim-check pattern and size guards](#12-the-claim-check-pattern-and-size-guards)
13. [Realtime without self-DDoS](#13-realtime-without-self-ddos)
14. [The cron fabric](#14-the-cron-fabric)

**Part II — The agent harness (on top)**
15. [The thesis: an agent is just a step type](#15-the-thesis-an-agent-is-just-a-step-type)
16. [The durable agent data model](#16-the-durable-agent-data-model)
17. [Save points vs. flight recorder](#17-save-points-vs-flight-recorder)
18. [Anatomy of the agent loop](#18-anatomy-of-the-agent-loop)
19. [Tools: the dual registry](#19-tools-the-dual-registry)
20. [Sub-agents and the dynamic DAG](#20-sub-agents-and-the-dynamic-dag)
21. [Cost governance: three nested caps](#21-cost-governance-three-nested-caps)
22. [Grounding and pruning](#22-grounding-and-pruning)
23. [Two front-doors: chat vs. workflow step](#23-two-front-doors-chat-vs-workflow-step)
24. [Crash recovery at the agent grain (rehydration)](#24-crash-recovery-at-the-agent-grain-rehydration)

**Part III — The memory model (the payoff)**
25. [Why the context window isn't the ceiling](#25-why-the-context-window-isnt-the-ceiling)

**Part IV — The aggregation layer**
26. [The Operations primitive](#26-the-operations-primitive)
27. [The seams we accept](#27-the-seams-we-accept)

**Part V — Build guide**
28. [Ten patterns to steal](#28-ten-patterns-to-steal)
29. [Recipe: add a new step type](#29-recipe-add-a-new-step-type)
30. [Glossary](#30-glossary)

---

# Part I — The workflow engine (the substrate)

## 1. The thesis: Postgres as the only state store

Most "agent frameworks" keep the plan in memory: a Python object graph, a
LangGraph state machine, a queue in Redis. That is fine until the process dies
mid-run — then the plan, the partial results, and the "where was I" pointer
all evaporate. For one-shot chat that is acceptable. For **long-running,
autonomous, large-data work** — "read all 1,000 records and file a compliance
report" — it is fatal: an hour of work vanishes because one worker got
recycled.

The production engine takes the opposite stance:

> **Postgres is the sole source of truth. There is no in-memory queue, no
> Redis, no LangGraph, no Temporal.** Every claim, lease, status transition,
> and event is a durable row. A crashed worker loses nothing because its state
> was never in the worker — it was always in the database.

The engine code is *stateless*: it reads the current state from Postgres,
advances it by one increment, writes the new state back, and can be killed at
any line without corrupting anything. This is the single most important idea
in the whole system. Everything else — leases, multi-attempt rows, the
claim-check pattern, the continuation handshake — exists to make "the database
is the truth and the compute is disposable" actually hold under concurrency
and failure.

The general lesson, if you are building your own: **decide up front where the
truth lives, and make the compute layer disposable.** If your truth is in a
process, your durability ceiling is that process's uptime. If your truth is in
a transactional database, your durability ceiling is the database's — which is
much, much higher, and someone else operates it.

What you give up: a layered, multi-table model has **seams** — two rows that
*should* agree can drift (§27). That is the price of durability, and it is a
far better problem to have than "the server restarted and the job is gone."

---

## 2. The 10,000-foot view

Two serverless functions are the entire runtime. A handful of Postgres tables
are the entire state. A pg_cron fabric is the safety net. (The platform runs
on a managed-Postgres provider whose serverless functions have hard limits —
roughly a 400s wall-clock ceiling and a 150s idle timeout — and those limits
shaped the architecture: nothing is allowed to *need* a long-lived process.)

```mermaid
flowchart TB
    subgraph Triggers["Triggers"]
      U["User action / upload / chat / schedule"]
    end

    subgraph Runtime["Runtime — two stateless serverless functions"]
      WE["workflow-executor<br/>(the DAG kernel: create runs, walk levels,<br/>dispatch steps, finalize)"]
      W["step-execution-worker<br/>(the queue consumer: claim parallel jobs,<br/>run them, trigger continuation)"]
    end

    subgraph State["State — Postgres is the ONLY truth"]
      DEF[("workflow_definitions")]
      RUNS[("workflow_runs")]
      STEPS[("step_executions")]
      EV[("step_execution_events")]
      AG[("agent_runs / agent_traces / agent_costs")]
    end

    subgraph Safety["pg_cron safety net"]
      C1["worker-tick (30s)"]
      C2["lease-reclaim (1m)"]
      C3["finalizer-sweep (2m)"]
    end

    U --> WE
    WE -->|"writes run state"| RUNS
    WE -->|"enqueue parallel jobs"| STEPS
    WE -->|"fire-and-forget kick"| W
    W -->|"claim + run + terminalize"| STEPS
    W -->|"all children done → continue"| WE
    STEPS -->|"trigger emits audit"| EV
    W -->|"agent step type"| AG
    C1 --> W
    C2 --> STEPS
    C3 --> WE
    classDef truth fill:#388bfd2e,stroke:#388bfd,stroke-width:2px
    classDef compute fill:transparent,stroke:#768390
    class DEF,RUNS,STEPS,EV,AG truth
    class WE,W,C1,C2,C3 compute
```

- **`workflow-executor`** is the **orchestrator**. It creates runs, resolves
  the DAG into execution levels, runs each step through a handler, and
  finalizes the run. It owns the run-level state machine.
- **`step-execution-worker`** is the **queue consumer**. The parallel work a
  step fans out (one row per document, one row per sub-agent) lands as
  `queued` rows; the worker claims them under a lease, runs them, and — when a
  step's children are all done — pokes the executor to aggregate and advance.

Neither function holds state between invocations. Both can be killed and
restarted freely. The **cron fabric** (§14) is the backstop: if a
fire-and-forget poke is lost, a timer picks the work up within seconds to
minutes. (This repo's miniature runs the same split as plain processes:
[`engine.ts`](../src/engine.ts), [`worker.ts`](../src/worker.ts),
[`sweeps.ts`](../src/sweeps.ts).)

---

## 3. The data model: four grains

The single most common reaction to this schema is "why are there *so many
tables*?" The answer: each table answers a **different question at a
different grain of resolution**. This is intentional layering modeled on real
workflow engines (Temporal, AWS Step Functions, Airflow), not sprawl — and it
has been pruned (a legacy separate jobs table was deleted once redundant; §4).

| Table | Grain | The question it answers |
|---|---|---|
| `workflow_runs` | **Run** (a "job") | "What top-level executions ran?" One row per run — a workflow execution, a chat turn, or a trigger. |
| `step_executions` | **Step + attempt** | "What tasks ran inside a run, and can I retry/replay them?" One row per step **per attempt**. **Source of truth for per-step state.** |
| `step_execution_events` | **Transition** | "What state changes happened, in order?" Append-only, trigger-emitted forensic log. |
| `agent_runs` | **Agent run** | "What did each agent do?" One row per agent — the master **and** each sub-agent. 1:1 with an agent step. |
| `agent_traces` | **LLM block / tool call** | "What did the agent think and do, block by block?" The fine-grained flight recorder. |
| `agent_costs` | **Cost event** | "What did each LLM call cost?" The ledger; rolls up into `agent_runs.total_cost_usd`. |
| `chat_messages` | **Conversation turn** | The user/assistant messages of a chat. |
| `chat_message_events` | **Chat SSE event** | The replayable event stream powering "show steps" history replay. |

### How they nest

```
workflow_runs ─────────────────────────── 1 row per run
  └─ step_executions ──────────────────── N rows (a step, per attempt)
        ├─ step_execution_events ───────── N rows: every state transition of that step
        └─ agent_runs ──────────────────── 1 row per agent step (master + each sub-agent)
              ├─ agent_traces ──────────── N rows: every LLM block + tool call (the detail)
              └─ agent_costs ───────────── N rows: per-LLM-call cost

  (chat only) chat_messages ── chat_message_events    the conversation + its replay stream
```

The ratios *are* the architecture. A single real agent run that did **15
iterations / 59 tool calls** produced **7 `step_executions` rows** (the master
+ ~6 sub-agents) but **133 `agent_traces` rows**. The engine reasons about the
work at the **run/step grain** (a handful of rows it can retry); the firehose
detail lives at the **trace grain** (queried on demand, never streamed).
Keeping the firehose out of the engine's tables is deliberate — see §13
(amplification).

**Build-guide takeaway:** pick your grains before you pick your tables.
"Run," "step/attempt," "agent," and "trace" are four genuinely different
questions. Fold two grains into one table and you either bloat a generic
table with type-specific columns or lose the ability to ask one of the
questions.

---

## 4. State stores and authority

Authority matters more than existence: for every fact, exactly one table is
the truth, and the rest are derived.

| Table | Role | Authority |
|---|---|---|
| `workflow_definitions` | Saved DAGs. Versioned. A system flag hides built-ins from the builder UI. | Source of truth for **definitions**. |
| `workflow_runs` | One row per execution. Run-level state machine: `status`, `current_step_id`, `completed_at`, `error_*`, `trigger_type`. Also carries the **plan snapshot** (§10). | Source of truth for **run-level state**. |
| `step_executions` | One row per `(run, step, iteration, attempt, step_type)` quintuple — the natural key. | **Source of truth for per-step state.** |
| `step_execution_events` | Append-only audit, driven by a status-transition trigger. | **Forensic only** — never authoritative. |
| `skills` | Dynamic skill registry. `visibility` + UI metadata gate who sees a skill. | Skill endpoint catalog. |

Two retired stores are worth naming because the *pruning* is the lesson:

- `workflow_runs.step_results` (one big JSONB) was the per-step truth in the
  first design. It was stripped from every write, then **dropped** once
  `step_executions` became the only per-step truth. One fact, one home.
- `workflow_jobs` (a separate queue table) held parallel jobs before the
  engine unified the queue *into* `step_executions`. Two tables describing the
  same work drift; it was deleted. **The step table is also the queue** — a
  child row at `status='queued'` *is* the job.

---

## 5. The step state machine

A `step_executions` row moves through a small, explicit set of statuses. This
is the heartbeat of the whole engine — claim, lease, terminalize, retry,
reclaim all turn on these transitions. (The miniature implements this machine
verbatim; see [doc 02](02-the-step-state-machine.md).)

```
                ┌──────────────────────────────────────────────┐
                │                                              │
  (insert) ──▶ queued ──claim──▶ claimed ──start──▶ running
                  │                  │                  │
                  │                  │                  ├──▶ succeeded      (terminal)
                  │                  │                  ├──▶ failed         (terminal)
                  │                  │                  ├──▶ skipped        (terminal)
                  │                  │                  ├──▶ cancelled      (terminal)
                  │                  │                  ├──▶ dead_letter    (terminal)
                  │                  │                  ├──▶ awaiting_approval ──resume──▶ running
                  │                  │                  └──▶ awaiting_children ──last child done──▶ succeeded/failed
                  │                  │
                  │                  └──lease expires──▶ queued   (reclaim cron)
                  └─worker retry (backoff)───────────▶ queued
```

`awaiting_children` is the **parent-waiting** status. A fan-out step, an agent
step that spawned sub-agents, or an Operation's spawn step (§26) parks here
while its children run; it is deliberately *not* counted as an active worker.
It did not exist at first — parents shared `running` with real synchronous
execution, which forced `step_type <> ...` workaround predicates into the
claim RPC and the stall detector. Once the status was added, every workaround
was deleted in the same change. When multiple queries need the same hack to
tell two cases apart, the schema is missing a word.

**Collapsing attempts to "what's current."** Because a retry writes a *new*
row (§6), a single logical step can have several rows. Any read that wants
"the current state of this step" must collapse them with a **status-priority
tiebreaker**, not a naive `MAX(attempt_number)`:

```
running / claimed (1) > awaiting_children (2) > awaiting_approval (3)
  > succeeded (4) > failed / dead_letter (5) > skipped (6) > cancelled (7)
```

Lower number wins; ties break on `attempt_number DESC`. (A step that
*succeeded* on attempt 1 then had a redundant attempt 2 *cancelled* is
logically `succeeded` — which raw `MAX` would wrongly report.) The canonical
helper is one exported function, mirrored byte-for-byte into the frontend
bundle because the two runtimes cannot share source — with a shared test
pinning the mirror. **Never inline ad-hoc dedup logic**: three reviewers once
spent a session converging on this exact ordering, which is precisely the kind
of logic that looks trivially rewritable and isn't.

---

## 6. The step lifecycle (wrapper vs. handler)

This is the engine's cleanest idea, and the one that makes the agent harness a
*plug-in* rather than a rewrite. Execution of a single step is split into two
roles:

- **The wrapper** (`executeOneStep` in the executor's engine module) owns
  everything generic: idempotency, the condition gate, branch routing, input
  mapping, the concurrency semaphore, cancellation checks, the pre- and
  post-handler checkpoint writes to `step_executions`, and persisting
  run-level state through the chokepoint.
- **The handler** owns only the *type-specific* work and the domain tables
  intrinsic to it. It receives a `HandlerContext`, does its job, and returns a
  `HandlerResult` with a **discriminated signal**: `completed`, `failed`,
  `skipped`, `paused`, or `continuing`. **A handler never *writes*
  `workflow_runs`** — only the wrapper does (a handler may read it).

```mermaid
flowchart TD
    A["Step enters executeOneStep"] --> B{Already terminal<br/>in-memory?}
    B -->|yes| Noop["noop (idempotent skip)"]
    B -->|no| C["Resolve handler from registry"]
    C --> D{Condition gate +<br/>branch routing pass?}
    D -->|no| Skip["status = skipped"]
    D -->|yes| E["Acquire semaphore<br/>(only if handler needs a slot)"]
    E --> F["Site 1: write step_executions row<br/>status = running (or awaiting_children<br/>for parent steps)"]
    F --> G["HANDLER.execute(ctx)"]
    G --> H["assertStepOutputSize (4MB guard)"]
    H --> I["Site 2: update step_executions<br/>with outcome + parent marker"]
    I --> J{signal?}
    J -->|completed / skipped| K["ok → next step"]
    J -->|paused| L["workflow_runs = awaiting_approval"]
    J -->|continuing| M["workflow_runs = continuing<br/>(wait for worker)"]
    J -->|failed| N{on_failure?}
    N -->|stop / retry| O["fail-stop → halt run"]
    N -->|skip / continue| K
```

The wrapper's contract with `step_executions` is two writes per step — a
**"running" checkpoint (Site 1)** before the handler, and an **outcome update
(Site 2)** after. The handler's result flows through the wrapper; the wrapper
decides halt-vs-continue based on the step's `on_failure` policy.

**The retry rule that everything downstream depends on:** a retried step
writes a **brand-new row at `attempt_number = N+1`**; the old terminal row
stays for audit. The engine never updates a row in place across attempts.
This is why the natural key has five columns and why reads must use the
canonical collapse. A single helper is the canonical "what's the next attempt
number" lookup.

**Build-guide takeaway:** separate the *generic execution envelope* from the
*type-specific work*, and make the seam a small discriminated-union return
type. Once you have this, adding a new kind of step (an approval, a fan-out, a
whole AI agent) is a new file — not a new branch threaded through your
orchestrator.

---

## 7. The handler registry (pluggability)

The wrapper dispatches by looking the step's `step_type` up in a registry. The
*entire* extension surface for a new step type is **one new file + one line in
an array**.

```ts
// step-handlers/index.ts (production)
const handlers = [
  skillHandler,              // 'skill'  — call a registered skill over HTTP
  approvalHandler,           // 'approval' — pause for a human
  conditionHandler,          // 'condition' — in-process boolean
  forEachHandler,            // 'for_each' — fan out N parallel children
  agentToolCallHandler,      // 'agent_tool_call' — run a whole AI agent
  spawnChildrenHandler,      // 'spawn_children' — Operations fan-out (§26)
  operationAggregateHandler, // 'operation_aggregate' — Operations index (§26)
  operationComposeHandler,   // 'operation_compose' — opt-in composed output (§26)
];
```

Every handler implements the same interface:

```ts
interface StepHandler {
  type: WorkflowStep["step_type"];   // discriminator, matches step_type
  needsSemaphoreSlot: boolean;       // does it hold a worker slot while running?
  execute(ctx: HandlerContext): Promise<HandlerResult>;
}
```

`needsSemaphoreSlot` is a nice detail: a `skill` step makes a 30s+ HTTP call
so it holds a concurrency slot; an `approval` returns instantly so it doesn't;
a `for_each` only inserts rows (the *children* hold slots on the worker) so it
doesn't either. The wrapper reads this flag to decide whether to acquire the
semaphore — the handler doesn't manage concurrency itself.

The eight production handlers:

| Handler | What it does | Slot? |
|---|---|---|
| `skill` | Looks up `step.skill_name` in the `skills` registry, calls it via one HTTP chokepoint, maps the response to a signal. Default retry 3× with 1s/2s/4s backoff; permanent 4xx breaks early. | yes |
| `approval` | Returns `paused`; the run halts at `awaiting_approval` until a human approves/rejects via the resume API. | no |
| `condition` | Evaluates a boolean expression in-process (microseconds); sets `output.branch` for downstream branch routing. | no |
| `for_each` | Fans an array into N `step_executions` children at `step_type='for_each_iteration'`, returns `continuing`. | no |
| `agent_tool_call` | Enqueues **one** agent child row, returns `continuing`. The agent itself runs on the worker. **This is the harness's entry point** (Part II). | no |
| `spawn_children` | Operations fan-out (§26): a **pure park** — writes a state marker and parks; a downstream drainer creates + runs the child runs. | no |
| `operation_aggregate` | Operations deliverable (§26): aggregates child runs into one **by-reference index** document (exactly-once via a claim token). | no |
| `operation_compose` | Operations **opt-in** deliverable (§26): surfaces each child run's output into one composed document. | no |

(The miniature ships the same registry shape with four handlers:
[`handlers/index.ts`](../src/handlers/index.ts).)

---

## 8. Parallelism: levels, fan-out, and the worker queue

The engine parallelizes at **two** levels, and it's important to keep them
distinct.

### 8a. DAG levels (breadth within a run)

`resolveExecutionOrder` is a plain topological sort (Kahn's algorithm): steps
with no unmet dependencies form level 0, their dependents form level 1, and so
on. **All steps in a level run concurrently** via `Promise.all`; the run
advances level by level. A workspace-scoped semaphore bounds how many
slot-holding steps run at once.

```mermaid
flowchart LR
    subgraph L0["Level 0 (parallel)"]
      A["download"]
    end
    subgraph L1["Level 1 (parallel)"]
      B["ocr"]
      C["parse_tabular"]
    end
    subgraph L2["Level 2"]
      D["chunk + embed"]
    end
    A --> B
    A --> C
    B --> D
    C --> D
```

### 8b. for_each fan-out (depth on one step)

DAG levels handle *different* steps in parallel. But "extract fields from 150
documents" is the *same* step over 150 items — and 150 sequential HTTP calls
would blow the platform's 400s wall-clock and 150s idle limits. That's what
`for_each` is for: it explodes one step into N **queued child rows** and hands
them to the worker pool.

```mermaid
sequenceDiagram
    participant EX as workflow-executor
    participant DB as step_executions
    participant WK as step-execution-worker
    participant SK as skill endpoint

    EX->>DB: INSERT N children (step_type='for_each_iteration', status='queued')
    EX->>DB: parent row → awaiting_children, metadata marker
    EX-->>WK: fire-and-forget kick
    Note over WK: also tick'd by cron every 30s
    loop until queue drains (BATCH_SIZE=2 at a time)
        WK->>DB: claim RPC (SKIP LOCKED + caps)
        WK->>SK: executeSkill(child.input)
        SK-->>WK: result
        WK->>DB: child → succeeded / dead_letter / queued(retry)
    end
    WK->>EX: triggerContinuations(run_id, step_id)  [when children terminal]
    EX->>DB: aggregate children → parent.output
    EX->>EX: executeFromCheckpoint advances the DAG
```

A nice specialization in the production fan-out: for the field-extraction
skill, each document is itself chunked into field-groups (fast-mode fields in
batches of 15, slow reasoning-mode fields in batches of 5) so **no single
child job** approaches the wall-clock limit. Aggregation then *rolls up* by
document so the UI shows "13 of 15 docs," not "130 of 150 field-chunks."

**The discovery hand-off.** When the worker finishes a step's last child, it
must tell the executor *which parent to advance*. It passes the `step_id`
directly (the **primary** path). A **fallback** path exists for the cron
safety net (which knows the `run_id` but not the `step_id`): it scans for the
parent row carrying a fan-out state marker in `metadata`. The fallback is
never removed — it is the only way a stalled run with no live worker ever
recovers.

---

## 9. The worker: claim, lease, heartbeat, retry, reclaim

The worker is a textbook durable job consumer. Its safety comes entirely from
the database — specifically from **atomic claims** and **time-boxed leases**.
(The miniature's [`worker.ts`](../src/worker.ts) is this section in ~150
lines; [doc 03](03-claim-lease-reclaim.md) walks the mechanics.)

```mermaid
flowchart TD
    Start["Worker wakes (cron tick / kick / self-invoke)"] --> Claim["claim RPC<br/>SELECT ... FOR UPDATE SKIP LOCKED<br/>+ per-workspace cap 6 + global cap 64"]
    Claim --> Got{Got rows?}
    Got -->|no| Exit["exit clean (empty)"]
    Got -->|yes| Run["status = running; start heartbeat"]
    Run --> Exec["executeSkill (or the agent loop)"]
    Exec --> Ok{success?}
    Ok -->|yes| Succ["status = succeeded, clear lease"]
    Ok -->|no, permanent 4xx| DL["status = dead_letter"]
    Ok -->|"no, transient & retries left"| RQ["status = queued, +retries,<br/>available_after = now + backoff"]
    Succ --> More{budget left & more work?}
    DL --> More
    RQ --> More
    More -->|yes| Claim
    More -->|no| Trig["triggerContinuations → executor"]
```

The load-bearing constants (named at the call site, tuned for the platform's
limits):

| Constant | Value | Why |
|---|---|---|
| `BATCH_SIZE` | 2 | Children claimed per loop — bounds in-flight work. |
| `LEASE_SECONDS` | 180 | A claimed row is "owned" for 180s; longer than any realistic skill so the heartbeat can keep up. |
| `HEARTBEAT_INTERVAL_MS` | 30s | Renew the lease well before it expires. |
| `INVOCATION_BUDGET_MS` | 330s | Exit cleanly before the platform's 400s wall-clock kill. |
| `WORKSPACE_CAP` / `GLOBAL_CAP` | 6 / 64 | Per-`(workspace, step_type)` and global in-flight caps (the workspace cap also throttles embedding concurrency). |
| backoff | 30s / 60s / 120s, cap 300s | Exponential + jitter; honors a server `Retry-After` hint, capped at 60s. |

**The claim is the whole trick.** The claim RPC is a single
`SELECT ... FOR UPDATE SKIP LOCKED` that atomically flips up to `BATCH_SIZE`
`queued` rows to `claimed`, stamps `claimed_by` + a lease deadline, and
enforces the caps — all in one transaction. Two workers racing the same row?
`SKIP LOCKED` means one gets it and the other moves on. No external lock
manager, no Redis — Postgres row locks *are* the coordination layer.

**The lease is the failsafe.** A `running` row whose worker vanished still has
a `lease_expires_at`. The reclaim cron (every minute) finds expired leases and
either requeues them (incrementing `retries` with backoff) or dead-letters
them when retries are exhausted. The heartbeat renews the lease every 30s
**but only for rows this worker still owns** (`WHERE claimed_by = WORKER_ID`)
— so if a row was reclaimed out from under it, the zombie worker's heartbeat
correctly no-ops instead of fighting the new owner.

**Cancellation** flips `workflow_runs.status = 'cancelled'`; a trigger fans
`cancelled` onto every in-flight step row for that run. Workers notice via the
status guard on their UPDATEs — a cancelled row simply no-ops the worker's
terminal write. Nobody asks a process to stop; the truth changes and every
process's next write against the truth quietly fails.

**Build-guide takeaway:** atomic-claim + lease + reclaim is the minimum viable
durable queue, and Postgres gives you all three for free (`SKIP LOCKED`, a
timestamp column, a cron). You do not need Celery/Sidekiq/Temporal to get
crash-resilient parallel work with at-least-once delivery.

---

## 10. Continuation and resume

A run that fans out can't finish in one executor invocation — the executor
returns `continuing` and exits while the worker chews through children.
Bringing the run *back to life* is the **continuation handshake**, and it
shares machinery with the user-driven resume modes. All of them re-enter the
same `executeFromCheckpoint` — nothing bypasses the run state machine.

```mermaid
flowchart TD
    R["POST /workflow-executor with resume_run_id"] --> RT{resume_type?}
    RT -->|approval| AP["handleApprovalResume<br/>approve → continue; reject → cancel"]
    RT -->|retry| RE["handleRetryResume<br/>BFS-reset chosen step + dependents,<br/>write new attempt rows"]
    RT -->|continuation| CO["handleJobQueueContinuation<br/>aggregate children → advance DAG"]
    CRON["finalizer sweep (2m)"] --> SW["find stalled runs → continuation"]
    SW --> CO
```

| Mode | Trigger | What it does |
|---|---|---|
| **approval** | Human clicks approve/reject on an `awaiting_approval` step. | Mirrors the decision into the step row in place (one logical gate = one row: `running → awaiting_approval → succeeded/failed`), then resumes or cancels the run. |
| **retry** | User re-runs a failed run from a chosen step. | BFS-traverses downstream dependents, computes the next attempt number per reset step, and writes **new attempt rows** alongside the old terminal ones. Old rows stay as audit. |
| **continuation** | Worker finished a fan-out step's last child. | Aggregates child outputs into the parent's output, finalizes the parent row, advances the DAG. **Idempotent** — fired while children are still pending, it just returns "still in progress." |

The continuation resolver reads the parent (primary step_id or fallback
marker scan), reads the parent's *current attempt's* children, and branches on
parent type: a `for_each` parent gets fan-in aggregation into
`{items, count, total}`; an agent parent gets the agent aggregator — master
terminal → finalize; master asleep + all sub-agents terminal → **wake the
master**; otherwise no-op and wait. That last branch is where the harness's
pause/resume lives (§20).

### A run owns its plan

The subtlest and most important resume rule: `runWorkflow` **snapshots the
resolved definition onto the run at creation**, and every resume resolves
steps *from the run* — never by re-reading the definitions table.

The failure that forced this: the engine originally re-fetched the *current*
definition on every resume. A definition edited mid-run — a builder edit or a
fleet-wide migration — reshaped a live run into a **hybrid matching neither
version, silently**: the context rebuilder keyed off the current step list,
so a completed-but-since-removed step just dropped out of downstream context.
Three consequences, all deliberate:

1. **Retry replays the ORIGINAL plan.** Fixing a step in the builder then
   hitting Retry does not apply the fix; the intended affordance is "start
   fresh with the current definition" as a *new run*. Re-resolving on retry
   would reintroduce the exact hybrid, since earlier steps already ran under
   the old plan.
2. **Input-contract migrations must drain.** A change to a step's input shape
   must keep the old shape working until every in-flight run drains — and an
   approval step can park a run for days, so that window is unbounded.
3. **The snapshot freezes the plan, not the implementation.** A skill name in
   the plan still resolves to freshly-deployed code, fleet-instant. Know which
   side of the line each change is on.

And a corollary caught in review: the snapshot check must not be a truthiness
check — an empty array is truthy, and a corrupt zero-step plan would run to
`completed` having done nothing. The canonical reader returns null for
empty/malformed snapshots so the fallback still rescues them.

**The finalizer sweep** is the belt to the fire-and-forget suspenders: every 2
minutes it finds runs stuck in `continuing` with no live worker and drives a
continuation. An earlier cleanup deleted a safety net of this class without a
replacement and paid for it in the very next end-to-end test — the rule since:
**never delete a backstop without naming its replacement.**

---

## 11. Chokepoints and invariants

A layered model can drift (two rows that should agree disagree). The defense
is **single chokepoints**: every class of write goes through one helper, and a
**CI-enforced structural test** fails the build if any function bypasses it.

| Concern | Goes through | One helper for... |
|---|---|---|
| `workflow_runs` state-machine UPDATEs | `updateRunState` (or `markRunFailedRaw` on terminal-failure paths that must bypass the size guard) | every run transition |
| `step_executions` writes | `upsertStepExecution` | every checkpoint |
| "Current attempt per step" reads | the canonical collapse helper (+ its frontend mirror) | every multi-attempt read |
| Outgoing internal service auth | one internal-auth helper | every internal call |
| Skill invocation (HTTP) | `executeSkill` | every skill call, with retry/permanent-error classification |
| File-byte fetch (claim-check) | one storage-download helper | every byte read |
| Serverless-function auth | four assert helpers (user / internal / dual / user-only) | every public endpoint |

The structural gates walk every source file and fail CI if a new function
writes `workflow_runs` directly or skips the auth guard — with an explicit
allowlist requiring written justification for exceptions. This is how a
chokepoint stays a chokepoint after the codebase outgrows one reviewer's
head. (The miniature demonstrates the same pattern on itself:
[`chokepoint.test.ts`](../test/chokepoint.test.ts).)

Two more load-bearing invariants worth internalizing:

- **Internal auth byte-compares a self-managed secret, not a platform-managed
  key.** The managed platform silently auto-rotates its service keys;
  byte-comparing against a rotating key caused two 401 cascades before the
  anchor moved to the one secret the platform never touches, behind one
  helper. Inventory which config you own versus rent.
- **Handler ownership.** The wrapper *exclusively* writes `workflow_runs`;
  each handler writes only its own domain tables. The agent handler writes
  `agent_runs` / `agent_traces` / `agent_costs`, never a column on the generic
  tables.

---

## 12. The claim-check pattern and size guards

Postgres is the truth — but you must not stuff *bulk payloads* (a PDF, 12 KB
of chunk text × thousands of rows, a giant model output) into run/step rows.
Doing so once blew out memory and IOPS. The fix is the **claim-check pattern**
(Enterprise Integration Patterns, 2003 — the same trick Temporal, Step
Functions, and Airflow use):

> Steps pass **references**, not payloads. File bytes live in object storage;
> a step carries a `file_path` and reads bytes on demand through one download
> helper. Large agent detail lives in `agent_traces`, queried on demand —
> never inlined into `step_executions`.

Two **size guards** enforce this at the boundary:

- `assertStepOutputSize` — **4 MB per step output**, checked the instant a
  handler returns. A regressing skill fails fast at the boundary instead of
  polluting the database.
- a cumulative guard — **8 MB per run**, streamed as a key-walk so it never
  materializes the whole JSON.

There are also hard `CHECK (octet_length(...))` constraints on the step
table's payload columns as a database-level backstop. A skill that
legitimately needs to emit more writes to a dedicated table and passes a
reference — exactly what the agent harness does with `agent_traces`.

---

## 13. Realtime without self-DDoS

The frontend subscribes to `step_executions` over the platform's
Postgres-changes realtime channel to animate progress badges live. But
fan-out iteration children carry ~12 KB of chunk text in their `input`, and at
22-document concurrent scale they generated **~7,000–12,000 events in 30
seconds** — which crashed the browser tab.

The fix is an **allowlist publication**: only
`step_type IN ('inline', 'agent_tool_call')` is broadcast. Everything else —
fan-out iteration children today, any high-volume type tomorrow — is silenced
at the database. The frontend picks up silenced rows via a **30-second
polling safety net**.

This is why the agent harness's user-facing parallelism (sub-agents that need
live "Researcher is searching…" updates) uses the agent step type (on the
allowlist) and **not** the fan-out child type (off it). A new high-volume step
type must be added to the allowlist deliberately, with a coverage check in the
runbook. The general rule: realtime is payload × row-count × subscribers —
a multiplication you price per row type, not a default you inherit.

---

## 14. The cron fabric

The crons are the engine's autonomic nervous system — the timers that make
"fire-and-forget" safe. A live production snapshot:

| Cron | Schedule | Role |
|---|---|---|
| worker tick | every 30s | Wake the worker (safety net for missed kicks). |
| lease reclaim | every 1m | Requeue/dead-letter rows with expired leases (dead-worker recovery). |
| finalizer sweep | every 2m | Drive continuations for runs stuck in `continuing` (lost-trigger recovery). |
| operation waker | every 2m | Advance Operations (§26): recover stalled Operations, drain pending children, finalize parents. |
| chat-orphan finalizer | every 5m | Close chat runs orphaned at `running` (the borrowed-lifecycle backstop, §27). |
| trace retention | daily | Purge `agent_traces` older than 90 days post-completion (runs/costs kept). |
| cost-row hygiene | daily | Delete unattributed planner cost rows past 30 days. |
| trash purge | daily | Soft-delete → hard-delete sweep. |
| various GC | 15m–hourly | Expired exports, rate-limit counters, ingestion stubs. |

The first five are the workflow/agent engine's resilience loop. Each one
recovers a *specific* lost message: a missed worker kick, a dead worker's
lease, a lost continuation trigger, a stalled Operation, an orphaned chat run.
Together they guarantee the system is **eventually consistent even if every
fire-and-forget HTTP call is dropped.** Because they run *inside* the database
(pg_cron), they also survive every application deploy.

---

# Part II — The agent harness (on top)

## 15. The thesis: an agent is just a step type

Here is the move that ties the whole document together. The workflow engine
already knows how to run a unit of work durably, in parallel, with retries and
leases and crash recovery. **An AI agent is one of those units of work.** So
the harness does not get its own engine — it plugs into the existing one as
`step_type='agent_tool_call'`.

```mermaid
flowchart LR
    subgraph Engine["The same workflow engine"]
      W["wrapper: executeOneStep"]
      REG["handler registry"]
    end
    subgraph Handlers["handlers"]
      SK["skill"]
      FE["for_each"]
      AG["agent_tool_call ⭐"]
    end
    subgraph Harness["The harness (worker-side)"]
      LOOP["processAgentToolCallJob<br/>(the agentic loop)"]
      AR[("agent_runs")]
      AT[("agent_traces")]
      AC[("agent_costs")]
    end
    W --> REG --> AG
    AG -->|"enqueue 1 row, return 'continuing'"| LOOP
    LOOP --> AR
    LOOP --> AT
    LOOP --> AC
    classDef truth fill:#388bfd2e,stroke:#388bfd,stroke-width:2px
    classDef compute fill:transparent,stroke:#768390
    class AR,AT,AC truth
    class W,REG,SK,FE,AG,LOOP compute
```

The handler is deliberately tiny and **architecturally identical to
`for_each`**: it does *not* run the agent. It inserts **one**
`step_executions` row at `step_type='agent_tool_call', status='queued'`,
carrying the agent's instructions in `input` (goal, system prompt, model, tool
catalog, config), fires a worker kick, and returns `continuing`. The agent's
actual multi-LLM-call loop runs on the **worker**, just like any other queued
job — which means it inherits leases, heartbeats, retries, reclaim, and
cancellation for free.

The worker's dispatch is one branch:

```ts
if (job.step_type === "agent_tool_call") {
  await processAgentToolCallJob(db, job);   // the harness
  return;
}
// ...otherwise the normal skill path
```

So the harness landed exactly as the engine was designed to be extended — one
handler file, one registry line, one worker branch. Everything in §§5–14
(state machine, leases, continuation, chokepoints, claim-check, realtime
allowlist, crons) applies to agents *unchanged*. That reuse is the payoff of
the wrapper/handler split. (An earlier, simpler single-pass agent engine
predated the harness; once the harness proved out, the old engine was deleted
and its remaining synchronous-query role reimplemented as a thin doorway over
this same loop — one engine, not two.)

---

## 16. The durable agent data model

The harness adds four tables. The key design choice is the **1:1 split**
between `step_executions` (the engine's generic step) and `agent_runs` (the
agent-specific record). The engine sees a generic step it can retry; the
agent-specific columns stay out of the generic table.

```
step_executions (step_type='agent_tool_call')   ←── the engine's view (retry unit)
        │  1:1 via agent_runs.step_execution_id
        ▼
agent_runs            ←── one row per agent: master AND each sub-agent
   ├─ goal, model, provider, system_prompt, config, tool_catalog_snapshot
   ├─ parent_agent_run_id          (NULL for master; set for sub-agents)
   ├─ recursion_depth, iterations_used, total_tool_calls, total_subagents_spawned
   ├─ total_cost_usd               (recursive rollup — see §21)
   ├─ status                       (running / awaiting_children / completed /
   │                                limit_exceeded / errored / cancelled)
   └─ final_state, final_output, warnings, completed_at
        │
        ├─ agent_traces  ←── one row per LLM block / tool call (the flight recorder)
        │     iteration, block_index, provider_role, block_type,
        │     content (JSONB), tool_name, token counts, metadata
        │
        └─ agent_costs   ←── one row per LLM call (the ledger)
              model, input/output/cache tokens, cost_usd, mode

workspace_agent_limits  ←── per-workspace caps: daily budget, max concurrent
                            agents, recursion-depth ceiling
```

A few load-bearing schema facts:

- `agent_runs` is **unique on `(step_execution_id, attempt_number)`**. A
  concurrent reclaim that tries to create a second agent run for the same
  step attempt hits the unique violation and switches to **find-or-resume**
  instead of duplicating the agent. This is what makes "the worker died and
  another picked it up" safe.
- `agent_traces` is unique on `(agent_run_id, iteration, block_index,
  provider_role, block_type)` — a natural key that makes trace writes
  idempotent under re-entry, which rehydration (§24) relies on. (The
  miniature uses the same trick: [`agent-sim.ts`](../src/agent-sim.ts).)
- `agent_costs` may attribute to an agent run and/or a workflow run; planner
  calls that predate a run may land unattributed and are garbage-collected by
  a daily cron.
- Sub-agent rows also pin *which persona/version* produced them
  (`subagent_class`, insert-only), for audit.

---

## 17. Save points vs. flight recorder

Two of these tables look similar but play opposite roles, and confusing them
is the most common way to misread the durability model.

- **`step_executions` = save points.** These are the spots the engine can
  **retry/resume from**. Coarse: roughly one per agent run. The **recovery
  unit**. A retry writes a new row; old rows stay for audit.
- **`agent_traces` = a flight recorder.** It records *everything* the agent
  did, but it is **not** a save point on its own — the engine cannot "resume
  from trace #87." It exists for introspection, audit, and (via rehydration,
  §24) to *rebuild* an agent's in-memory state.
- **`chat_message_events` = the replay stream** — what gets played back to
  the user ("show steps"). A UX concern, not a recovery mechanism.

The consequence for failure handling: **the recovery unit is the whole step
(the whole agent run), not the individual tool call.** If an agent breaks at
tool call #59 of an 80-call run, the engine retries the **whole agent run** as
a fresh attempt. The failed attempt's traces remain as audit; the new attempt
is fresh (modulo rehydration, which can restore the message history — §24).

This is *also* the motivation for the Operations primitive (§26): you do not
want a 1,000-record report as one giant agent that breaks at record #847 and
restarts all 1,000. You decompose it into 1,000 **child runs**, each its own
recovery unit — a break at #847 retries only #847.

```
step_executions = "what big units ran, and can I retry them"   (engine concern)
agent_traces    = "exactly what the agent thought and did"      (introspection)
chat_message_events = "play the session back to the user"       (UX)
```

---

## 18. Anatomy of the agent loop

This is the heart of the harness: `processAgentToolCallJob`. It is a custom
tool-use loop — **no framework** — built so the same code serves both the
synchronous chat path and the asynchronous worker path via injected
dependencies.

```mermaid
flowchart TD
    A["processAgentToolCallJob(db, job, opts)"] --> B["step → running; start heartbeat<br/>(skipped for chat-claimed rows)"]
    B --> C["runAgentScaffold:<br/>INSERT agent_runs (capacity + tenancy checks),<br/>find-or-resume on unique violation"]
    C --> D["buildInitialState:<br/>system prompt + goal + tool catalog<br/>(append spawn_subagent if allowed)"]
    D --> E{loop: runAgentIteration}
    E --> F["checkCaps + workspace daily budget"]
    F -->|cap hit| LE["limit_exceeded (terminal by design)"]
    F -->|ok| G["call LLM (stream or non-stream)"]
    G --> H["persist every block → agent_traces"]
    H --> I["write cost → agent_costs (triggers rollup)"]
    I --> J{LLM returned...}
    J -->|tool_use| K["dispatch tools,<br/>append tool_result, prune window"]
    K --> E
    J -->|final_answer| M{grounding gate<br/>satisfied?}
    M -->|no, no real tool ran| E
    M -->|yes| N["completeAgentRun → completed + final_output"]
    K -->|spawn_subagent| P["pause: awaiting_children (§20)"]
    N --> Z["outcome dispatcher → terminal step write"]
    LE --> Z
    P --> Z
```

The **outcome dispatcher** maps the loop's result onto a terminal
`step_executions` write, each with the right retry semantics:

| Outcome | step write | Retry? |
|---|---|---|
| `completed` | `succeeded` + output | n/a |
| `limit_exceeded` | `dead_letter`, no retry | **no** — a cap hit is terminal by design; retrying just burns more of whatever the cap bounded |
| `awaiting_children` | park, clear claim | n/a — a planned pause, not a failure |
| `errored` | retry if budget left, else `dead_letter` | yes |
| `race_terminal` | read the winner's status; defer | special — concurrency edge |

One iteration is the canonical agentic step: build the LLM request (with
prompt-cache hints derived from the prune window), call the model (streaming
tokens as narrative events for chat, one shot for the worker), **persist every
block to `agent_traces` and the cost to `agent_costs`**, append the assistant
turn to the in-memory transcript, and return `tool_use` (run the tools, loop)
or `final_answer` (done). The trace write is what makes the agent **durable
and auditable** — and what makes rehydration possible.

**Build-guide takeaway:** the loop itself is ~20 lines of logic — call model,
run tools, append, repeat until final answer or a cap. The *engineering* is
everything around it: persisting each block durably, metering cost on every
call, checking caps before every call, and structuring the whole thing as
dependency-injected functions so one loop body serves a streaming UI and a
headless worker.

---

## 19. Tools: the dual registry

The agent has tools; some are simple in-process functions, others are full
serverless endpoints. The production system runs **two registries**, on
purpose, and the relationship is worth understanding because it's a common
source of confusion.

```mermaid
flowchart TB
    subgraph InCode["In-code registry — buildCoreToolsMap()"]
      KB["~10 knowledge-base tools: list/count/search documents,<br/>query tabular data, read sections/full docs,<br/>schema + extraction readers, export"]
      CMP["evaluate_math (deterministic)"]
      PLAN["plan-control bookkeeping tools"]
      SPAWN["spawn_subagent (added at runtime when allowed)"]
    end
    subgraph DB["DB registry — skills table"]
      MIRROR["core tools mirrored as rows<br/>(kept in sync by a coverage gate)"]
      ING["ingestion skills (visibility: workflow-only)"]
      EXT["extraction / policy / doc-ops skills (public)"]
    end
    LOOP["agent loop"] --> InCode
    LOOP -.->|"workspace skills filtered to public visibility"| DB
```

- **The in-code registry** hardcodes the agent's core tools for reliability
  and zero-DB-lookup latency. Some (the plan-control tools) have no HTTP
  endpoint at all — they're handled in-process to drive the chat UI.
- **The DB registry** (`skills` table) is the *workflow* catalog: "one SQL
  INSERT + one serverless function = a new capability." Each row declares a
  name, an input schema (so the builder UI auto-discovers it), an endpoint,
  and a visibility (`public` = agent + UI; `workflow_only` = DAG + UI, hidden
  from the agent; `internal` = DAG only). The dozen ingestion skills are
  workflow-only so they never clutter the agent's tool list.

Both are invoked through one HTTP chokepoint (`executeSkill`), which resolves
a skill name to an endpoint, authenticates with the internal-auth helper,
enforces a per-skill timeout, and **classifies the response**: permanent 4xx →
don't retry; transient (429/5xx/network) → retry. That classification is what
lets the worker decide dead-letter vs. requeue without bespoke per-call logic.

This dual registry is **accepted, documented debt** — slated for
consolidation. Calling it out honestly: the cost is two places that can drift
(pinned together by a coverage gate in the meantime); the benefit is hardcoded
reliability for core tools + zero-deploy extensibility for everything else.
There was once a *third* copy — an ungated hand-copy inside a legacy engine —
and it was the worst drift hazard in the codebase until that engine was
deleted. Two registries with a gate is livable; two registries plus an
ungated copy was not.

---

## 20. Sub-agents and the dynamic DAG

A single agent's working memory is bounded by the LLM context window. The
escape hatch is **sub-agents**: the master spawns a focused agent that does
heavy lifting in *its own* fresh context window and returns a **compact
summary**. Master + N sub-agents process far more than one window —
"map-reduce for context." And crucially, **the execution graph grows as the
agent works** — it is not drawn up front. This is a **dynamic DAG**.

Here is the full pause/resume dance, the most intricate — and most elegant —
part of the harness:

```mermaid
sequenceDiagram
    participant M as Master agent (worker)
    participant RPC as spawn RPC (atomic)
    participant DB as step_executions / agent_runs
    participant WK as worker (sub-agents)
    participant AGG as continuation aggregator

    M->>RPC: spawn_subagent(class, goal)
    RPC->>DB: INSERT child step (agent_tool_call, queued)<br/>and INSERT agent_runs (parent = master)<br/>(atomic, under master FOR UPDATE — enforces max spawns)
    RPC-->>M: spawned
    M->>DB: master step → awaiting_children (pauses, runs no code)
    WK->>DB: claim + run each sub-agent (own context window)
    WK->>DB: sub-agent → terminal — cost rolls UP to master
    WK->>AGG: triggerContinuation(run, master step_id)
    AGG->>DB: all sub-agents terminal? → wake master (status → queued)
    AGG-->>WK: kick worker
    WK->>M: re-claim master, rehydrate
    Note over M: rebuild messages from agent_traces +<br/>synthesize sub-agent outputs as tool_results
    M->>M: continue loop with sub-agent results in context
```

Mechanism, step by step:

1. **Spawn is atomic.** A single RPC — under a `FOR UPDATE` lock on the
   master's `agent_runs` row — inserts the child step row *and* the child
   agent row *and* increments the spawn counter, enforcing the max-spawn cap
   with no check-then-act race. The child's `iteration_index` is derived by
   hashing the provider's tool-call id (collision-safe at the ≤10 parallel
   spawns models emit in practice).
2. **The master pauses.** It writes `awaiting_children` and runs no code. Its
   sub-agents are ordinary agent rows the worker pool claims — so sub-agents
   get the *same* lease/heartbeat/retry machinery as everything else.
3. **Cost rolls up while the master sleeps.** Every sub-agent cost INSERT
   fires a trigger that walks `parent_agent_run_id` upward, adding the cost to
   every ancestor's `total_cost_usd` (§21).
4. **The aggregator wakes the master.** Because the master is asleep,
   *something else* must notice when its children finish. That's the
   continuation aggregator (§10's agent branch): on each continuation it
   checks "master asleep + all sub-agents terminal?" and if so flips the
   master back to `queued` and kicks the worker — atomically guarded so a
   cap-cancel or a user-cancel can't race it.
5. **The master rehydrates.** When re-claimed, it reads its own
   `agent_traces` to **rebuild its message history**, reads its sub-agents'
   final outputs, and synthesizes those into tool-result messages via an
   atomic RPC — then the loop continues with the sub-agents' answers in
   context. The master never held the sub-agents' work in memory across the
   pause; it reconstructed everything from durable rows.

**This is the dynamic DAG in action:** a tool call creates new graph nodes
*at the moment the model decides to*, and the engine's existing
fan-out/continuation machinery handles them as first-class citizens. The plan
emerges during execution, and the tables record it as it goes.

---

## 21. Cost governance: three nested caps

Autonomous agents that spawn agents are a runaway-spend risk. The harness
bounds spend with **three nested caps**, all defaulting in one config module
plus a per-workspace limits table.

```mermaid
flowchart TD
    Call["each LLM call"] --> WS{workspace daily<br/>budget exceeded?}
    WS -->|"budget ≤ 0 → spend paused"| Stop1["limit_exceeded"]
    WS -->|"spend > budget"| Stop1
    WS -->|ok| TREE{per-tree cost/duration<br/>exceeded?}
    TREE -->|yes| Stop2["limit_exceeded"]
    TREE -->|no| RUN{per-run iterations/<br/>tool-calls exceeded?}
    RUN -->|yes| Stop3["limit_exceeded"]
    RUN -->|no| Go["proceed"]
```

| Cap | Default | Scope | Enforced where |
|---|---|---|---|
| **Per-workspace daily** | **$50/day** (per-workspace override available) | all agent spend in a workspace, UTC-midnight window | checked via a daily-spend RPC before every call. A budget of ≤ 0 doubles as an **operator pause switch**. |
| **Per-run / per-tree** | **$5.00** + 30-min wall-clock | one agent **tree** (master + all sub-agents, via the rollup) | in the loop **while awake**; on the aggregator **while paused** |
| **Per-run iteration** | **25 iterations / 50 tool calls** | one agent's own loop | at the top of each iteration |

The subtle, important piece is the **paused-master gap**. A master's own cap
check only fires while it's *awake* — but the instant it spawns sub-agents it
parks and runs no code, while its sub-agents keep accruing cost (which rolls
up to the master). Nothing would read that rollup against the cap until the
master wakes — and it only wakes *after* every sub-agent is already terminal.
So the master could never self-cancel its in-flight descendants.

The fix runs tree-cap enforcement on the **aggregator** (which *does* run
while the master sleeps, on every continuation): it reads the per-tree rollup
off the master's row, and if a cap is exceeded, terminalizes the master —
which makes the existing "master terminal → cascade-cancel pending
sub-agents" path fire. It evaluates **cost and duration only** (the counters
that change while paused); iteration counters are master-local and frozen
during the pause, so checking them would be vacuous.

Both enforcement points read the **same** cap parser from the **same** config
module — that shared source is what makes the awake check and the paused
check provably consistent. Whatever your enforcement point is, ask what
happens while the enforcer is asleep.

---

## 22. Grounding and pruning

Two behaviors keep a long-running, retrieval-based agent honest and within
its window.

**Forced grounding** (the fabrication fix). An LLM asked a question about
documents will sometimes answer from its parametric memory *before reading
anything* — confidently, and wrong. The structural fix: when grounding is
required (it is, for the chat master), the loop **rejects any final answer
produced before at least one real (non-bookkeeping) tool ran this turn**, and
on a forced round sends `tool_choice: required` with the real-tools-only
catalog. The math tool and the plan-control tools are explicitly
*bookkeeping* — they don't satisfy grounding. This is a *structural*
enforcement, not a prompt plea, which is the whole point: a prompt that says
"please cite sources" is a probabilistic mitigation; a loop that refuses to
emit an ungrounded answer is a guarantee.

A related lesson from the same family: when an agent blew past its
external-search budget, removing the search tools from the catalog did **not**
stop it — a model conditioned by its own prior tool calls keeps emitting them,
and the provider API accepts tool calls that aren't in the current request's
list. Tool-list filtering is advisory under history-conditioning. The real
wall counts consecutive unproductive turns at the scaffold level and
force-terminates, salvaging the best already-written answer — which still has
to pass the same grounding gate before it ships.

**Pruning** (the window fix). As the transcript grows, old tool results
(12 KB of chunk text each) would blow the context window. The loop maintains a
**prune window**: older tool-result bodies are truncated (with a metadata flag
on the trace so the audit trail records what was trimmed), while the prune
anchor doubles as the **prompt-cache breakpoint** — the stable prefix (system
+ tools + pruned history) is cached provider-side and only the fresh tail is
re-read. Pruning extends how long an agent can run inside one window;
rehydration (§24) and sub-agents (§20) extend it across windows.

---

## 23. Two front-doors: chat vs. workflow step

The same loop serves two very different surfaces. The difference is entirely
in the **driver** — who runs the loop and how — injected via an options
object (`onEvent`, `streamLLM`, orchestrator overrides).

```mermaid
flowchart TB
    subgraph Sync["Synchronous — chat (live UI)"]
      U["User sends a chat message"] --> H["chat handler"]
      H --> R1["INSERT workflow_run (trigger_type='chat')<br/>+ master step (claimed by the chat surface)"]
      R1 --> SSE["run loop INLINE in the SSE stream<br/>streaming on, events → chat_message_events"]
      SSE --> Live["tokens stream to browser in real time"]
    end
    subgraph Async["Asynchronous — workflow agent step"]
      WF["Workflow reaches an agent step"] --> EN["enqueue 1 queued row, return"]
      EN --> WORK["worker claims + runs the SAME loop<br/>headless, may take minutes/hours"]
      WORK --> AGGV["continuation aggregates → DAG advances"]
    end
    SSE -. same code .- WORK
```

| | Synchronous chat | Asynchronous workflow step |
|---|---|---|
| Entry | chat SSE function | agent handler → worker |
| Who runs the loop | the SSE function, **inline** | the **worker** |
| Streaming | yes — per-token narrative events, sub-second to the browser | no — headless |
| Lifecycle | bounded by the SSE connection; **never reclaimed** (chat-claimed rows are carved out of the reclaim crons) | full lease/heartbeat/reclaim |
| Cancel | "Stop" sets the run cancelled; a 1s poll aborts the in-flight LLM stream | run cancel → cascade trigger |
| Caps | chat config (same defaults, shallow recursion, grounding on) | per-run config / workspace limits |

**The chat-rides-on-`workflow_runs` seam.** A chat turn isn't really a
workflow, but it **borrows a run row** as a cancel handle and lifecycle
anchor. Pragmatic — no separate engine for chat — but the chat code must
*remember* to terminalize that borrowed row on every path. It didn't once:
runs stuck at `running` forever counted against concurrency caps and blocked
unrelated work tenant-wide. The fix — terminalize on every exit path, plus an
orphan-finalizer cron as backstop — is why §27 lists this as an honest seam:
if you borrow a lifecycle, you own its funeral.

---

## 24. Crash recovery at the agent grain (rehydration)

§17 said the recovery unit is the whole agent run — a crash retries the run
fresh. **Rehydration** is the refinement that turns the flight recorder into
a resume point, so a recovered agent doesn't redo work it already did.

The key insight: **rehydration creates no new rows.** The rows already exist —
`agent_traces` holds every iteration and block. Rehydration is the *read-back*
logic: on a wake or reclaim, read the existing traces → reconstruct the
message history → continue from the last completed iteration.

```
agent crashes / is reclaimed after iteration 8
        │
        ▼
read agent_traces (iterations 0..8 already durable)
        │
        ▼
rebuild the conversation from traces
        │
        ▼
continue at iteration 9   (NOT iteration 0)
```

This read-back serves **both** rehydration cases, sharing one reconstruction
helper:

- **Planned pause** — a master waking from `awaiting_children` rebuilds its
  messages from traces and synthesizes its sub-agents' results (§20).
- **Crash / lease-reclaim** — any agent reclaimed mid-run (lease expires →
  requeued at the **same** attempt → re-claim hits the unique key →
  find-or-resume sees a live run) rebuilds from traces and resumes at the
  last completed iteration. This path carries three guards the planned-pause
  path doesn't need: it is **fail-safe** (any reconstruction error → fresh
  start, so a transient probe failure can never dead-letter a run); it
  **completes an in-flight tool call** whose result was never recorded with a
  synthetic "interrupted — verify before retrying" tool result rather than
  silently re-executing a side-effecting call; and it runs a **structural
  transcript validator** that falls back to fresh rather than send the
  provider a malformed request.

What rehydration provides and what it doesn't: it gives **iteration-level
resume** (crashed after iteration 8 → resume at 9). It does **not** make each
tool call a retry point, and it does **not** extend the context *window* — a
resumed agent still rebuilds a conversation that must fit the window, which is
exactly why pruning and sub-agents stay load-bearing. (The miniature's
[`chaos-agent` demo](../demo/chaos-agent.ts) shows the crash/reclaim case
live: SIGKILL mid-iteration, a new pid resumes at the right spot.)

---

# Part III — The memory model (the payoff)

## 25. Why the context window isn't the ceiling

Everything above exists to support one claim, which is the technical core of
the product vision — a general-purpose AI operations layer:

> **A single LLM call's working memory is always bounded by the context
> window — but the *system's* effective memory is essentially unbounded.**

Three mechanisms get you there, and they are exactly the three you've now
seen:

```mermaid
flowchart TB
    subgraph Bounded["Bounded (always)"]
      WIN["one LLM call's working memory = the context window"]
    end
    subgraph Unbounded["Unbounded (the system)"]
      RET["1. Durable state in Postgres<br/>agent_traces, step outputs, the corpus —<br/>retrieved on demand, not held in context"]
      SUB["2. Sub-agents = fresh windows<br/>each does heavy work in its own window,<br/>returns a compact summary (map-reduce)"]
      DEC["3. Decompose into many runs<br/>1,000 records = 1,000 fresh windows,<br/>aggregated at the data layer (Operations, §26)"]
    end
    WIN --> RET
    WIN --> SUB
    WIN --> DEC
```

The four memory layers:

| Layer | Bounded? | Backed by |
|---|---|---|
| Working memory (one LLM call) | **Bounded** (context window) | the model |
| Parallel working memories | scales horizontally | sub-agents / child runs |
| Long-term memory | **Unbounded**, durable | Postgres (traces, step outputs, the corpus) |
| Survives crashes | yes | the durable step layer + rehydration |

So "keep spawning steps" → each new step / sub-agent / child run gets a
**fresh context budget**, and Postgres is the **shared long-term memory** that
ties them together and survives crashes. That is how you build long-horizon,
large-data autonomous work with no single context window as the ceiling.

**The honest caveat:** this yields an unbounded *system* by **composing many
bounded agents + durable storage** — not one magically-infinite agent. The
engineering skill is **decomposition**: arranging the work so no single agent
ever needs more than fits. The whole architecture is a machine for making
that decomposition durable.

---

# Part IV — The aggregation layer

## 26. The Operations primitive

The engine composes one level further up: an **Operation** is a
parent-of-*runs*. One Operation kicks off **N child runs**, advances as they
terminate, then **aggregates** their outputs into one deliverable — showing
the user **one** surface instead of N. It's how "generate a report across
1,000 records" actually executes.

```mermaid
flowchart TD
    OP["Operation parent run<br/>parent DAG = [spawn_children, aggregate]"]
    OP --> SPAWN["spawn_children — a PURE PARK<br/>writes a state marker, parks at awaiting_children"]
    SPAWN --> DRAIN["drainer (advisory-lock-bounded claim RPC)<br/>creates + runs children at the workspace's concurrency cap"]
    DRAIN --> C1["child run #1 (own recovery unit)"]
    DRAIN --> Cdots["…"]
    DRAIN --> CN["child run #N"]
    C1 --> WAKE["completion-driven wake (fast path)<br/>+ waker cron every 2m (backstop)"]
    Cdots --> WAKE
    CN --> WAKE
    WAKE --> AGG["aggregate step (runs inline)<br/>→ one by-reference manifest document"]
```

Design points that carry over to any parent-of-runs layer:

- **It reuses the engine wholesale.** The Operation parent is an ordinary run
  whose two-step DAG is `spawn_children → aggregate`. Children are ordinary
  runs linked by a single new `parent_run_id` column. Almost no new schema —
  one column and one bookkeeping table — because the composition rides
  existing machinery.
- **The spawn step is a pure park** — the third instance of the "parent
  parks, a downstream driver does the work" shape (after fan-out→worker and
  agent→worker). A **single bounded drainer**, serialized per Operation by a
  Postgres advisory lock, owns child creation and execution at the tenant's
  concurrency cap. Fan-out never lives in the parked step itself.
- **Cadence is completion-driven with a cron backstop.** A child reaching
  terminal fires a fire-and-forget wake (replenish the next wave, advance the
  parent *now*); the 2-minute waker cron remains as reconciliation for
  dropped wakes and SQL-side terminals. Fast path for latency, timer for
  correctness — the same pattern as §10, one level up.
- **The aggregate is exactly-once via a claim token** (a claimed-at column
  compare-and-set), and it produces a **by-reference manifest**: an index of
  `{item, child_run_id, status}` — the child run id *is* the pointer — never
  a copy of the children's bulk output. Claim-check again, one level up. A
  lost-claim path returns "continuing" rather than "completed," so a run can
  never finalize without its deliverable existing.
- **`operation_compose` is the opt-in third parent step** (appended to the
  DAG only when the caller requests a composed output): same inline-run,
  claim-token, never-finalize-without-a-deliverable rules as the aggregate,
  but instead of the by-reference index it surfaces each child run's actual
  output into one composed document. The by-reference manifest stays the
  default; composition is paid for only when asked.
- **Why it exists at all:** §17's decomposition principle at the run grain. A
  1,000-record job as one giant agent breaks at #847 and restarts everything;
  as 1,000 child runs, #847 retries alone. The caps (§21) bound the spend the
  same shape would otherwise run away with, which is why the front door
  carries a pre-spawn cost gate and a max-children fuse.

---

## 27. The seams we accept

A layered, durable model has real costs. Naming them honestly is part of the
design — and each is mitigated, not ignored.

1. **Chat rides on `workflow_runs`.** A chat turn borrows a run row as a
   cancel handle + lifecycle anchor (§23). Pragmatic, but the chat code must
   terminalize the borrowed row on every path; it didn't once (the zombie-run
   incident). Mitigated by terminalize-on-every-exit + an orphan-finalizer
   cron.
2. **`step_executions` ↔ `agent_runs` is a 1:1 split.** Two tables for one
   conceptual "an agent ran." Justified (it keeps the generic step table free
   of agent-specific columns) but it's a join you pay on every agent read.
3. **The dual tool registry** (§19) — in-code map vs. the DB skills table:
   two places that can drift, pinned together by a coverage gate, with full
   consolidation queued.
4. **Consistency gaps are inherent.** When one truth is split across rows in
   two tables, they *can* disagree (step says `succeeded`, run says
   `running`). A single-table design can't have this; the layered model can.
   The mitigation is the **centralized write chokepoint** (§11) — which is
   exactly why bypassing it is a CI-failing offense.

Why accept all this? Because the alternatives are worse. The mega-table
failures the layering avoids are not hypothetical: the realtime
**amplification** crash (§13) and the **OOM/IOPS** blow-up (§12) both actually
happened, and both are engineered away by keeping firehose detail in
dedicated tables and passing references instead of payloads. Seams that can
drift (mitigated by a chokepoint) are a far better problem to have than a
browser-crashing event storm or an out-of-memory database.

---

# Part V — Build guide

## 28. Ten patterns to steal

If you take nothing else from this document, take these. Each is general,
each is load-bearing here, and each has decades of enterprise precedent.

1. **Postgres as the only state store.** Make the compute disposable; put the
   truth in a transactional database. Your durability ceiling becomes the
   database's, not a process's uptime. (§1)
2. **Pick grains before tables.** Run / step-attempt / agent / trace are four
   different questions. One table per grain; don't fold. (§3)
3. **Wrapper vs. handler.** Separate the generic execution envelope from
   type-specific work; make the seam a small discriminated-union return. New
   step types become new files. (§6, §7)
4. **Atomic claim + lease + reclaim.** `SELECT … FOR UPDATE SKIP LOCKED` +
   `lease_expires_at` + a reclaim cron is a complete durable queue. No Redis,
   no Celery, no Temporal required. (§9)
5. **Multi-attempt rows, never update-in-place.** A retry writes attempt N+1;
   old rows stay for audit. Collapse to "current" with a status-priority
   tiebreaker, not `MAX()`. (§5, §6)
6. **Claim-check, not payloads.** Pass references (a file path, a trace
   table); never inline bulk bytes into state rows. Enforce with size guards
   at the boundary. (§12)
7. **Single chokepoints + CI gates.** Route every class of write through one
   helper, and add a structural test that fails the build on bypass. This is
   how invariants survive a growing codebase. (§11)
8. **An agent is a step type.** Don't build a second engine for agents. Plug
   the loop into the existing handler registry and inherit leases, retries,
   and recovery for free. (§15)
9. **Save points vs. flight recorder.** Coarse, retryable save points +
   a fine append-only flight recorder. Recover at the save-point grain;
   rebuild memory from the flight recorder. (§17, §24)
10. **Decompose to beat the context window.** Sub-agents (fresh windows) and
    child runs (Operations) + durable shared memory = unbounded *system*
    memory from bounded agents. The skill is decomposition. (§25)

Two cross-cutting ones that don't fit the count but matter as much: **cap
spend in config, enforced at every LLM call and at the paused-master
aggregator** (§21); and **structural enforcement over prompt pleas** — a loop
that refuses an ungrounded answer beats a prompt that asks for citations
(§22).

## 29. Recipe: add a new step type

The concrete checklist, generalized from how the agent step itself landed:

1. **Create a handler file** implementing `StepHandler` (`type`,
   `needsSemaphoreSlot`, `execute`). Return a `HandlerResult` with the right
   signal; write only your domain tables; **never touch `workflow_runs`.**
2. **Register it** — one line in the handlers array.
3. **For parallel fan-out**, write child rows at `status='queued'` with your
   `step_type`; the claim RPC is step-type-agnostic and the worker's
   claim/lease/retry machinery picks them up. Add a worker dispatch branch if
   your children need custom processing (as the agent does).
4. **For live UI**, add your step type to the realtime allowlist
   (deliberately — only if the volume is safe). Otherwise the polling
   safety net covers it.
5. **Pick one retry layer** per row: in-handler retry *or* worker-queue retry
   (`queued` + backoff). Don't double-retry.
6. **Put cost/iteration guardrails in handler/run config**, not in the
   engine.
7. **Multi-attempt:** stamp `attempt_number` on any child rows you fan out
   (inherit the parent's), and route all "current attempt" reads through the
   canonical collapse.

The wrapper gives you idempotency, the condition gate, branch routing, input
mapping, the semaphore, cancellation, and the checkpoint writes — for free.

## 30. Glossary

- **Run** — one top-level execution (`workflow_runs` row): a workflow, a chat
  turn, or a trigger.
- **Step / attempt** — one unit of work in a run, per try (`step_executions`
  row). The retry/recovery unit.
- **Handler** — the code for one `step_type`. The wrapper runs it; it owns
  only its domain.
- **for_each** — the engine's parallel fan-out primitive (one step → N child
  rows on the worker pool).
- **agent_tool_call** — the step type that *is* an AI agent (the harness's
  entry point).
- **Operation** — a parent-of-runs layer (§26): one Operation fans out N
  child runs, a waker advances it, an aggregate step emits one by-reference
  deliverable.
- **Continuation** — the worker→executor handshake that aggregates a fan-out
  step's children and advances the DAG.
- **Lease** — the time-boxed ownership stamp that makes dead-worker recovery
  possible.
- **Claim-check** — passing references (file paths, trace tables) instead of
  bulk payloads through state rows.
- **Save point** — a coarse, retryable position (`step_executions`).
- **Flight recorder** — the fine, append-only record of everything the agent
  did (`agent_traces`); not itself a resume point.
- **Rehydration** — rebuilding an agent's in-memory message history from its
  durable traces to resume at the last iteration.
- **Tree** — a master agent plus all its (transitive) sub-agents; the
  cost-cap unit.
- **Chokepoint** — the one helper every write of a given class must go
  through, guarded by a CI structural test.

---

*Originally written as the internal architecture reference for the production
system; published with customer, vendor, and credential specifics removed.
The runnable miniature in this repository implements the substrate described
in Part I plus the rehydration core of Part II — see the
[README](../README.md) for the chaos demos that prove the properties this
document claims.*
