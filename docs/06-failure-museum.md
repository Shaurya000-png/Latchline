# The Failure Museum

Thirteen production incidents from the system this repo distills — plus one
caught live in this repository itself — and what each one permanently changed
about the architecture. Names and identifiers are genericized; the failures,
numbers, and lessons are real.

Why publish failures? Because architecture docs describe what you built, but
incidents describe **why you had no choice**. Every pattern in this repo that
looks over-engineered — append-only attempts, status-priority collapse, guarded
writes, structural tests, reconciliation timers — is scar tissue from one of
these. A design defended only by taste is negotiable; a design defended by an
outage is not.

Format per exhibit: what happened → root cause → the fix → the general lesson.

---

## 1. The key we didn't own

**What happened.** Every internal service-to-service call started returning 401
— twice, two days apart, each time with zero code changes deployed. Ingestion,
fan-out, scheduled jobs: all dead in place.

**Root cause.** Internal-call authentication byte-compared a platform-managed
service key. The managed platform **silently auto-rotates** that key. The first
time, we "fixed" it by re-reading the key more freshly — which just made the
window smaller. The second cascade proved the class: any auth check anchored on
a value another system can rotate without telling you is a scheduled outage.

**The fix.** All internal auth now byte-compares **one self-managed secret**
that the platform never touches, routed through a single helper. The
platform-managed key is no longer accepted in any auth context, so a rotation
can no longer cascade.

**Lesson.** Inventory which config values you *own* versus *rent*. Never build
an invariant on a rented value. And when a stable system suddenly 401s with no
deploy, suspect rotation before regression.

---

## 2. The run that mutated mid-flight

**What happened.** A workflow definition was edited while runs were in flight.
The live runs didn't fail — worse, they **continued under the new definition**,
becoming hybrids of two versions: steps that had already executed under the old
plan, steps that would now execute under the new one, and completed steps that
silently dropped out of downstream context because the new plan no longer
contained them.

**Root cause.** The engine re-read the definition table on every resume. The
implicit assumption — "definitions don't change during a run" — was false the
moment a user could edit while a run was parked (and a parked approval can wait
for days).

**The fix.** A run **snapshots its plan at creation** ([`workflow_runs.plan`](../db/schema.sql))
and every resume resolves steps from the run, never from the definition. Three
consequences, all deliberate:

- retrying a run replays the **original** plan — fixing the definition requires
  a *new* run, because "half old plan, half new plan" is exactly the hybrid the
  snapshot exists to prevent;
- a migration that changes a step's input contract must keep the old shape
  working until every in-flight run drains — and with human-approval parks,
  that window is unbounded;
- the snapshot freezes the *plan*, not the *implementation* — code deploys
  still affect in-flight runs instantly. Know which side of that line each
  change is on.

There was a corollary bug in the fix itself: the fallback check was written as
"if the snapshot exists" — and an empty array is truthy, so a corrupt zero-step
snapshot ran to `completed` having done nothing. The canonical reader treats
empty/malformed snapshots as absent.

**Lesson.** Any state a long-lived execution reads twice must be versioned or
snapshotted. And container truthiness (`[]`, `{}`) is not a validity check.

---

## 3. The realtime firehose that crashed the browser

**What happened.** At 22-document concurrent processing, the web app's tab
froze and died. The backend was fine. The database was fine. The *browser* was
the component that fell over.

**Root cause.** The UI subscribed to live step-change events to animate
progress. Fan-out child rows carried ~12 KB of payload each, and a big parallel
batch emitted **~7,000–12,000 events in 30 seconds** — payload × row-count ×
subscriber amplification nobody had priced.

**The fix.** An **allowlist publication**: only low-volume, user-meaningful
step types are broadcast; high-volume child types are silenced at the database
and the UI picks them up with a 30-second polling safety net. Any new step type
must be *deliberately* added to the allowlist, with a coverage check.

**Lesson.** Realtime is a multiplication, not a feature flag. Decide per row
type whether it broadcasts, and keep bulk payloads out of rows that fan out —
the browser is part of your distributed system and it is the weakest node.

---

## 4. The retry that erased history

**What happened.** Debugging a flaky step, we went looking for the evidence of
the earlier failed try — and it didn't exist. The retry had overwritten the
step's row in place. The audit trail for every retried step was a lie: it
showed only the final state, as if the failure had never happened.

**Root cause.** Retry was implemented as UPDATE. The step row was doing two
jobs — "current state" and "history" — and UPDATE picks one.

**The fix.** **Append-only attempts.** A retry writes a brand-new row at
`attempt_number = N+1`; the old terminal row stays forever. The natural key
grew to five columns — `(run, step, iteration, attempt, step_type)` — and every
"what's current" read collapses attempts with a **status-priority tiebreaker**,
not `MAX(attempt)`: a step that succeeded on attempt 1 and had a redundant
attempt 2 cancelled is *succeeded*, which naive MAX gets wrong. The collapse
lives in exactly one function ([`pickCurrentAttempts`](../src/state.ts)) after
three reviewers spent a session converging on the ordering — per-consumer dedup
logic diverges silently.

**Lesson.** Never make one row serve both "current" and "ever happened."
Append attempts; derive currency through one canonical reader.

---

## 5. The step output that took down the database

**What happened.** Large documents started OOM-ing the pipeline and hammering
IOPS. Runs didn't just fail — they degraded the database for everyone.

**Root cause.** Step outputs accumulated into a single JSONB blob on the run
row. Every step rewrote a growing multi-megabyte value: quadratic write
amplification with run length, unbounded row growth with document size.

**The fix.** Three layers, one principle. Per-step rows instead of a run-level
blob. The **claim-check pattern** for anything bulky: steps pass *references*
(a file path, a table key); bytes live in object storage or a dedicated table.
And **size guards at the boundary** — the engine rejects an oversized handler
output the instant it returns (4 MB per step, 8 MB per run in production;
this repo enforces the same idea with a smaller limit plus a database `CHECK`
as the backstop), so a regressing step fails loudly at the seam instead of
poisoning state.

**Lesson.** State rows are for coordination, not cargo. Enforce that with
guards at the boundary, because "we'll be careful" does not survive the second
teammate or the tenth feature.

---

## 6. The zombie that blocked a workspace

**What happened.** Interactive chat sessions started failing tenant-wide — and
so did *unrelated* background work in the same tenant. Nothing was visibly
running.

**Root cause.** Chat turns borrowed a workflow-run row as their lifecycle
handle (a pragmatic reuse: cancel button, status, one engine). One exit path
forgot to terminalize the borrowed row. Runs accumulated at `running` forever,
the concurrency caps counted them as live work, and the caps — correctly —
refused new work.

**The fix.** Terminalize the borrowed row on **every** exit path, plus a
janitor cron that closes orphaned rows past a staleness threshold. The deeper
fix was naming the pattern: if a subsystem borrows a lifecycle row, it owns
that row's funeral, and every borrowed handle gets a leak detector.

**Lesson.** Reusing a primitive is fine; reusing it *without inheriting its
termination obligations* is a leak with a delay timer. And caps turn leaks into
outages — which is also how you find them.

---

## 7. The safety net we deleted

**What happened.** We deleted an old reconciliation cron, confident the new
continuation path made it redundant. The very next end-to-end smoke test
produced a run that stalled forever: a fire-and-forget wakeup got lost, and
nothing existed to notice.

**Root cause.** Overconfidence in the happy path. Every hop in the engine has a
fast poke that can be dropped (process death between commit and poke, network
blip, timeout). The cron *was* the delivery guarantee, not a legacy artifact.

**The fix.** Reinstated as the finalizer sweep, and promoted to a rule:
**every fire-and-forget message must have a timer that notices it was
dropped.** Recovery latency is tunable; recovery *existence* is not. Deleting a
backstop now requires naming its replacement first.

**Lesson.** In a distributed system the question is never "can this message be
lost" — it can — but "what notices." Sweeps over hope.

---

## 8. The UPDATE that couldn't see its own column

**What happened.** An atomic claim written as a client-library UPDATE —
"set the claim column where the claim column is null" — failed at runtime with
*column does not exist*. The column very much existed. Every hermetic test was
green.

**Root cause.** The API gateway in front of Postgres compiles that UPDATE into
a CTE shape in which the filtered-and-SET column falls out of scope. The bug
lives in the translation layer — which mocks, by construction, do not run.

**The fix.** Claims moved into a SQL function (as in [`claim_jobs`](../db/schema.sql))
where the transaction and scoping semantics are exactly what Postgres says.
Plus a testing rule: every new *pattern* of database interaction gets one live
smoke against the real substrate before it ships, because a mock can only fail
in ways its author imagined.

**Lesson.** Whatever sits between your code and your database is part of your
semantics. Atomic operations belong in the database's own language.

---

## 9. The EXCEPTION block that rolled back its own cleanup

**What happened.** A stuck-claim recovery pattern — catch the error, release
the claim, re-raise — worked perfectly in every direct SQL test, and did
nothing in production: claims stayed stuck.

**Root cause.** Through the API gateway, the entire RPC executes in one
transaction. The re-raise rolled back the whole transaction, *including the
release we had just carefully written*. Pure PL/pgSQL semantics said one
thing; the caller's transaction boundary said another.

**The fix.** Cleanup moved to a **separate transaction** issued by the caller's
error handler. The claim's release no longer shares fate with the failure that
made it necessary.

**Lesson.** Transaction boundaries are drawn by the caller, not by the function
that hopes to survive its own exception. Recovery writes must not share a
transaction with the thing they recover from.

---

## 10. The agent that wouldn't stop searching

**What happened.** An autonomous agent hit its external-search budget. We
removed the search tools from its tool catalog — the obvious fix. The model
**kept emitting search calls anyway**, turn after turn, until it burned its
entire iteration cap producing nothing.

**Root cause.** A conversation full of successful search calls conditions the
model to keep making them; the provider API happily accepts a tool call that
isn't in the current request's tool list. Catalog filtering is **advisory**
under history-conditioning. Our "hard stop" was a suggestion.

**The fix.** A wall at the *scaffold* level: the loop counts consecutive turns
that produced only budget-redirected calls and no productive tool use, and
after a grace turn it force-terminates — salvaging the best already-written
answer, which still has to pass the same grounding gate as any normal answer
(an ungrounded salvage fails closed rather than shipping).

**Lesson.** With LLMs, prompts and tool lists are probabilistic influence;
guarantees live only in the harness — in code that can refuse. Budget
enforcement, grounding, and termination all belong at the scaffold.

---

## 11. The agent that started over

**What happened.** A worker died mid-agent (lease reclaim did its job; another
worker picked the agent up). The resumed agent began again at iteration 0 —
re-running side-effecting tools it had already run and re-paying for every
token of work it had already done.

**Root cause.** The agent's working memory lived only in process RAM. The
durable step row said *what* to retry ("the whole agent") but nothing preserved
*where it was*. Retry-the-unit is correct for stateless steps and brutal for
an 80-tool-call agent.

**The fix.** **Rehydration** — this repo demos it live in
[`chaos-agent`](../demo/chaos-agent.ts). Every block the agent produces is
persisted to a trace table (the flight recorder) with an idempotent natural
key; on re-entry the agent reads its own traces back, rebuilds its message
history, and resumes at the first incomplete iteration. Production hardening
worth copying: rehydration is **fail-safe** (any reconstruction error falls
back to a fresh start rather than dead-lettering the run), and a tool call
that was in flight at the moment of death gets a synthetic "interrupted —
verify before retrying" result instead of being silently re-executed.

**Lesson.** Separate the save points (coarse: what can be retried) from the
flight recorder (fine: everything that happened). Recovery uses the coarse
grain to decide *what*, and the fine grain to rebuild *where*.

---

## 12. The purge that jammed on a forgotten table

**What happened.** The nightly hard-delete job started failing every night. A
feature shipped weeks earlier had added a table with a foreign key into the
data being purged — and the purge's hand-maintained cascade didn't know about
it. One FK error wedged the entire nightly cycle.

**Root cause.** A destructive cascade maintained from memory. The cascade
enumerated ~37 tables in FK-aware order; adding table 38 required knowing the
list existed.

**The fix.** Cascade edits now start with an **inbound-FK sweep from the
catalog** (`pg_constraint`), not from anyone's recollection. The sweep found
three *more* latent jams beyond the two that had already fired. The class was
the bug; the observed failures were samples.

**Lesson.** Anything that must enumerate "all the Xs" needs a queryable source
of truth for X. When one instance of a class-bug fires, sweep for the class
before patching the instance.

---

## 13. Two parents in one trench coat

**What happened.** No outage — a slow accumulation of `step_type <> ...`
workaround predicates in the claim RPC, the stall detector, and the metrics,
each needed to stop a *waiting* fan-out parent from being counted as *running*
work.

**Root cause.** Parents parked while their children ran, but the schema had no
word for it: they shared `running` with steps that were actually executing.
Every consumer had to re-derive "running but not really" for itself.

**The fix.** A first-class status — `awaiting_children` — and the deletion of
every workaround predicate in the same change. Waiting parents became
schema-distinguishable, the claim RPC and concurrency caps got simpler, and the
distinction shows up in this repo's [state machine](02-the-step-state-machine.md)
as a given, because it should have been one on day one.

**Lesson.** When multiple queries need the same workaround predicate to tell
two cases apart, your schema is missing a word. Add the status; delete the
hacks in the same commit.

---

## 14. The chaos test that couldn't fail (caught in this repo, pre-publication)

**What happened.** Before this repo went public, an independent adversarial
review did what reviews should: it mutated the code to break the exact
guarantees the two flagship chaos tests advertise. It made the idempotency key
include the retry number — the precise bug the exactly-once design exists to
prevent — and hardcoded the agent's rehydration loop to restart at iteration
0. **Both chaos tests stayed green.**

**Root cause.** Two different ways for a test to become a trophy instead of a
tripwire. The fan-out demo task slept *first* and recorded its effect *last*,
so every SIGKILL landed before an effect existed — the dedup branch had
**zero coverage**, and "exactly 24 rows" held vacuously. And the agent's
traces are idempotent by design, which means *repeated work is durably
invisible*: an agent that redid iterations 0–2 produced byte-identical
traces, so no trace-based assertion could ever notice.

**The fix.** Three parts, all now in the tree: effects are recorded *before*
the kill window, and the chaos test only accepts a kill that strands a job
whose effect already exists — so every run now contains **witnessed** key
collisions, asserted directly. The agent gained an append-only **execution
ledger** (no dedup, one row per actual tool call) — executions must equal
iterations, which the broken-rehydration mutation immediately violates. And
both of the review's mutations were re-run against the hardened tests to
prove they now fail. Bonus: the ledger instantly caught a *real* window on
its first day — a kill landing between a tool executing and its result being
recorded caused a legitimate re-execution, now closed by completing the
record from the ledger instead of re-running the tool (the miniature's
version of production's synthetic "interrupted" result).

**Lesson.** A green test proves nothing until you've watched it go red. For
any test whose name contains a guarantee, break the guarantee on purpose and
confirm the test notices — mutation is the only honest audit of a test suite.
And beware idempotent persistence in your *assertions*: the same property
that makes writes safe makes repeats invisible, so proving non-repetition
requires a witness that is deliberately NOT idempotent.

---

## The minor gallery

Small exhibits, same energy:

- **The 5-second false timeout.** An in-database HTTP helper defaults to a 5s
  timeout — and reports "timeout" while the request it fired *keeps running and
  succeeds*. A false failure signal on top of a true success is the worst
  combination: always set the timeout explicitly, and never assume "timed out"
  means "didn't happen."
- **The model that retired out from under us.** A hardcoded dated LLM model ID
  started 404ing months later when the provider retired it. Model IDs are
  rented config too (see exhibit 1) — pin them in one place with an upgrade
  path, and when an LLM call 404s, suspect retirement before code.

---

## What the museum teaches, compressed

1. **Own your invariants.** Rented values (platform keys, model IDs, gateway
   semantics) change without your consent. Anchor invariants on things you
   control, and know which is which. (1, 8, 9, minor gallery)
2. **Timers over hope.** Every fire-and-forget needs a sweep that notices.
   Recovery latency is a tuning knob; recovery existence is a design decision.
   (7, and the whole engine)
3. **Append, don't overwrite.** History you can overwrite is not history.
   Currency is a *derived view* through one canonical reader. (4, 2)
4. **Structure beats vigilance.** Size guards, allowlists, status words,
   structural tests, scaffold walls — every "be careful" that mattered
   eventually became code that refuses. (3, 5, 10, 13)
5. **The class is the bug.** One observed failure is a sample from a
   distribution. Sweep the catalog, fix the class. (12, 8)
