# An AI agent is just a step type

The most consequential architecture decision in the production system this repo
distills: when it came time to run autonomous AI agents — long-horizon,
multi-tool, sub-agent-spawning, cost-metered — **we did not build an agent
engine.** The workflow engine already knew how to run a unit of work durably,
in parallel, with leases, retries, crash recovery, and cancellation. An agent
is one of those units.

```mermaid
flowchart LR
    subgraph Engine["The same engine"]
      W["wrapper (advance)"] --> REG["handler registry"]
    end
    REG --> T["task"]
    REG --> FE["for_each"]
    REG --> AG["agent  ⭐"]
    AG -->|"enqueue 1 child row, park"| Q[("the same worker queue")]
    Q --> LOOP["agent loop on a worker:<br/>think -> act -> persist -> repeat"]
    LOOP --> AT[("agent_traces<br/>(flight recorder)")]
    classDef truth fill:#388bfd2e,stroke:#388bfd,stroke-width:2px
    classDef compute fill:transparent,stroke:#768390
    class Q,AT truth
    class W,REG,T,FE,AG,LOOP compute
```

The [`agent` handler](../src/handlers/agent.ts) is architecturally identical
to `for_each`: it runs no agent code. It enqueues **one child row** onto the
same queue that runs fan-out children, parks, and returns. The agent's loop
executes on a worker — so it inherits claims, leases, heartbeats, reclaim,
retries, cancellation, and fan-in **unchanged**. In the production system the
entire integration surface was one handler file, one registry line, and one
worker dispatch branch.

The alternative — a bespoke agent runtime — re-implements all of that
machinery, worse, on a deadline, next to an identical proven copy. Every
framework that treats "agents" as a new execution category is making that
trade; it's the wrong trade.

## Save points vs. the flight recorder

Two tables that look similar and play opposite roles. Confusing them is the
most common way to misread a durable-agent design:

- **`step_executions` = save points.** Coarse — roughly one per agent. What
  the engine can retry. A failed agent retries as a whole fresh attempt.
- **`agent_traces` = the flight recorder.** Fine — one row per thought, tool
  call, tool result. The engine cannot "retry from trace #87"; the traces
  exist for audit, introspection, and *rehydration*.

The split answers the awkward question every durable-agent design faces: "the
agent broke at tool call 59 of 80 — now what?" The save-point grain decides
**what** re-runs (the agent). The flight recorder rebuilds **where it was**.

## Rehydration: kill the process, keep the mind

The naive recovery — retry the whole agent from iteration 0 — re-executes
side-effecting tools and re-pays for every token already spent. Production hit
exactly that
([Failure Museum #11](06-failure-museum.md#11-the-agent-that-started-over)).

The fix, demoed live by [`chaos-agent`](../demo/chaos-agent.ts) and implemented
in [`agent-sim.ts`](../src/agent-sim.ts):

1. **Persist every block as it happens**, under an idempotent natural key
   `(run, step, attempt, iteration, block_index)` — re-writing an existing
   block is a no-op, so persistence survives re-entry.
2. **On (re)entry, read your own traces back.** Count complete iterations,
   recover their tool results, resume at the first incomplete iteration.
3. A new pid continues a dead agent's train of thought because the train of
   thought was never in the process. Working memory is a *cache* of the flight
   recorder, not the other way around.

Production hardening worth copying if you build this for real: rehydration is
**fail-safe** (any reconstruction error → fresh start, never a dead-lettered
run), and a tool call in flight at the moment of death — executed, but with no
recorded result — must NOT be silently re-executed. The miniature implements
that guard deterministically: an append-only **execution ledger** witnesses
every actual tool call, and rehydration completes the record from the ledger
instead of re-running the tool ([`agent-sim.ts`](../src/agent-sim.ts)).
Production, whose tools aren't deterministic, closes the same window with a
synthetic "interrupted — verify before retrying" result. Either way the
invariant is what the chaos test asserts: executions equal iterations, under
kills landing at any instant — an assertion this repo could not honestly make
at first, because a live run caught exactly that window firing.

## What the production harness adds above this miniature

This repo's agent is single-agent and scripted (so it runs keyless in CI). The
production harness on the same substrate adds four layers, each of which slots
into machinery you have already seen:

**Sub-agents as a dynamic DAG.** The master agent can spawn focused sub-agents
— each is just *another child row on the same queue*, created atomically under
a lock that enforces a spawn cap. The master parks at `awaiting_children` (the
same status fan-out parents use), the fan-in wakes it when the children
terminate, and it rehydrates with their results synthesized into its message
history. The execution graph **grows at runtime, at the model's initiative**,
and the engine needs nothing new: spawn = insert child rows, park, fan-in.
Map-reduce for context windows.

**Cost governance as nested caps.** Autonomous agents that spawn agents are a
runaway-bill generator. Three nested caps, checked before every LLM call:
per-run (iterations / tool calls), per-tree (dollar + wall-clock cap over a
master and all its descendants, via a cost rollup that ascends the parent
chain), per-tenant (daily budget; zero doubles as an operator pause switch).
The subtle bug class: a **parked** master runs no code while its children
spend — so the cap on the tree is *also* enforced by the fan-in aggregator,
which does run. Whatever your enforcement point is, ask what happens while the
enforcer is asleep.

**Grounding as a structural gate.** An agent asked about documents will
sometimes answer from parametric memory without reading anything — fluently and
wrong. The production fix is not a prompt asking for citations; it's a loop
that **refuses to emit** a final answer until at least one real
(non-bookkeeping) tool ran, forcing a tool round if necessary. Prompts are
probabilistic influence; the guarantee lives in code that can refuse — same
lesson as [Failure Museum #10](06-failure-museum.md#10-the-agent-that-wouldnt-stop-searching),
where removing a tool from the catalog didn't stop the model from calling it,
and the real wall had to live in the scaffold.

**The memory model — why the context window isn't the ceiling.** A single LLM
call's working memory is always bounded by the window. The *system's* memory
is not:

| Layer | Bounded? | Backed by |
|---|---|---|
| One call's working memory | yes — the window | the model |
| Parallel working memories | scales horizontally | sub-agents / child runs, each a fresh window |
| Long-term memory | unbounded, durable | Postgres: traces, step outputs, the searched corpus |
| Crash survival | yes | save points + rehydration |

Old tool results get pruned out of the live window (the audit copy stays in
traces); heavy work gets delegated to sub-agents that return compact summaries;
thousand-item jobs decompose into thousands of *child runs*, each its own
recovery unit, aggregated at the data layer. The honest statement: this yields
an unbounded **system** by composing many bounded agents over durable shared
state — not one magically infinite agent. The engineering skill is
decomposition, and the engine is the machine that makes decomposition durable.
