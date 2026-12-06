# Latchline Architecture

## 1. High-Level Architecture

Latchline uses PostgreSQL as the single source of truth for workflow state, queue coordination, lease management, execution events, side-effect deduplication, and AI agent traces. Application processes (API server, workers, sweeper) are stateless and horizontally replaceable.

```mermaid
flowchart TB
    Client["React Web UI"] -->|HTTP + SSE| API["HTTP API (src/api/server.ts)"]
    API -->|Session Auth & Rate Limit| API
    API -->|startRun / resumeApproval / retryRun / cancelRun| Engine["Workflow Engine (src/engine.ts, src/resume.ts)"]
    Engine -->|CAS Writes| State["State Chokepoint (src/state.ts)"]
    State --> DB[("PostgreSQL")]
    Worker["Workers (src/worker.ts)"] -->|claim_jobs / Heartbeat / Complete| DB
    Worker -->|runContinuation| Engine
    Sweeper["Sweeper (src/sweeps.ts)"] -->|reclaim_expired / finalizerSweep| DB
    DB -->|getRunStreamCursor + getRunDetail| API
```

---

## 2. Workflow Creation & Execution Lifecycle

1. `POST /api/runs` validates the workflow name and DAG via `validateWorkflowPlan()` (`src/api/validate-plan.ts`).
2. `startRun()` (`src/engine.ts`) inserts a `workflow_runs` row with the snapshotted `plan` (`status = 'running'`, `owner_id` scoped to the session).
3. `advance()` computes topological levels via `computeLevels()` (`src/dag.ts`) and executes each level's steps via `executeOneStep()`.
4. Inline `task` steps run in-process; `approval` steps park at `awaiting_approval`; `for_each` and `agent` steps enqueue child rows (`for_each_iteration` / `agent_run`) onto `step_executions` and park the parent at `awaiting_children`.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API / Engine
    participant DB as PostgreSQL
    participant W as Worker

    C->>A: POST /api/runs
    A->>DB: INSERT workflow_runs (running)
    A->>DB: INSERT step_executions (for_each -> awaiting_children, children -> queued)
    W->>DB: SELECT * FROM claim_jobs(...)
    DB-->>W: Child rows (status = running, lease set)
    W->>W: Authorize (FOR SHARE run, FOR UPDATE step) & run task
    W->>DB: UPDATE step_executions SET status = 'succeeded'
    W->>A: runContinuation() -> finalize parent -> advance()
    A->>DB: UPDATE workflow_runs SET status = 'completed'
```

---

## 3. DAG Dependency Resolution

- `computeLevels()` (`src/dag.ts`) validates that step IDs are unique, all `depends_on` references exist, and no cycles exist, grouping steps into topological levels (`0..N`).
- Steps within the same level run concurrently (`Promise.all`); level `k + 1` starts only after all steps in level `k` succeed (or fail with `on_failure: "continue"`).

---

## 4. Queue Claiming

- `claim_jobs(p_worker_id, p_batch_size, p_lease_seconds)` (`db/schema.sql`) atomically selects up to `p_batch_size` `queued` worker rows (`for_each_iteration`, `agent_run`) whose `available_after <= now()` and whose parent `workflow_runs.status` is non-terminal (`not in ('completed','failed','cancelled')`).
- Concurrency safety comes from `FOR UPDATE OF q SKIP LOCKED`, flipping `status = 'running'`, `claimed_by`, and `lease_expires_at` in one SQL statement.

---

## 5. Worker Execution & Atomic Authorization

Inside `processJob()` (`src/worker.ts`):
1. Opens a short authorization transaction (`BEGIN`), locks `workflow_runs(id)` `FOR SHARE` and `step_executions(id)` `FOR UPDATE` (preventing races with `markRunFailed()` / `cancelRun()`).
2. Confirms `workflow_runs.status` is non-terminal and `step_executions` is still owned by `cfg.workerId` and `running`.
3. Synchronously invokes the task/agent handler (attaching a `.catch(() => {})` guard so immediate async rejections do not fire `unhandledRejection` before commit), then commits and releases the authorization connection.
4. Awaits the handler's Promise outside the transaction, then executes a guarded completion update (`WHERE id = $1 AND claimed_by = $2 AND status = 'running'`).

---

## 6. Lease Renewal & Recovery

- While a job executes, `processJob()` sends periodic heartbeats (`renewWorkerLease` SQL: `WHERE id = $1 AND claimed_by = $2 AND status IN ('claimed','running')`).
- If a worker dies (`SIGKILL`), its lease expires; `reclaimSweep()` (`src/sweeps.ts` -> `reclaim_expired()`) locks expired rows with `FOR UPDATE SKIP LOCKED` and either requeues them (`retries + 1`, exponential `available_after`) or marks them `dead_letter`.
- A slow zombie worker waking up later cannot renew its lease or overwrite completion because `claimed_by` and `status` guards match `0` rows.

```mermaid
flowchart LR
    W1["Worker A claims job<br/>(lease until T+15s)"] -->|SIGKILL| Dead["Worker A dies"]
    Dead --> Exp["T+15s: lease_expires_at < now()"]
    Exp --> Sw["Sweeper: reclaim_expired()"]
    Sw -->|retries < max| Q["Requeued (status='queued', retries+1)"]
    Q --> W2["Worker B claims & executes"]
    W2 --> FX["Idempotent side_effects + completion"]
```

---

## 7. Retry Behavior

- **Queue-level retry (transient worker failure)**: Reuses the same `step_executions` row, increments `retries`, and sets `available_after` backoff.
- **Run-level retry (`retryRun()` in `src/resume.ts`)**: Executed in a single PostgreSQL transaction—flips `workflow_runs.status` from `'failed'` to `'running'` first, then inserts new `queued` rows at `attempt_number = max + 1` for the target step and its transitive dependents, preserving prior attempts for audit.

---

## 8. Side-Effect Idempotency

- Task handlers record external effects via `ctx.recordSideEffect(key, payload)` (`src/task-registry.ts`), which inserts into `side_effects` using `ON CONFLICT (idempotency_key) DO NOTHING`.
- Because `idempotency_key` is derived from logical step identity (excluding `attempt_number`), retries and crash recoveries never duplicate side effects.

---

## 9. Failure & Cancellation Lifecycle

- Every `workflow_runs` update passes through `updateRunState()` / `markRunFailed()` (`src/state.ts`), enforced structurally by `test/chokepoint.test.ts`.
- On transition to `'cancelled'` or `'failed'`, `trg_cascade_cancel` (`cascade_cancel_step_executions()`) runs in the same transaction, flipping all active sibling rows (`queued`, `claimed`, `running`, `awaiting_children`, `awaiting_approval`) to `'cancelled'` and clearing `claimed_by` / `lease_expires_at` while leaving already-terminal rows (`failed`, `succeeded`, etc.) intact.
- `trg_guard_step_execution_insert` (`BEFORE INSERT ON step_executions`) locks `workflow_runs(id)` `FOR SHARE` and suppresses (`RETURN NULL`) late child inserts into terminal runs.

```mermaid
sequenceDiagram
    participant W as Sibling Worker Tx
    participant E as Engine (markRunFailed)
    participant DB as PostgreSQL (trg_cascade_cancel)
    participant SSE as SSE Stream

    W->>DB: BEGIN; UPDATE step_executions (step-b -> succeeded)
    E->>DB: UPDATE workflow_runs SET status = 'failed'
    DB->>DB: trg_cascade_cancel blocks on step-b row lock
    W->>DB: COMMIT (step-b = succeeded, event emitted)
    DB-->>DB: Unblocks, cancels remaining active siblings, commits run = failed
    SSE->>DB: getRunStreamCursor() -> sees failed + updated eventCount
    SSE-->>SSE: Sends complete final snapshot, then closes
```

---

## 10. Event Persistence & SSE Delivery

- `trg_emit_step_execution_event` (`AFTER INSERT OR UPDATE ON step_executions`) inserts a row into `step_execution_events` whenever a step is inserted or `status` changes.
- `getRunEvents(db, runId)` (`src/queries.ts`) returns events ordered by `id ASC`.
- `GET /api/runs/:id/stream` (`src/api/server.ts`) polls `getRunStreamCursor()` (`updatedAt`, `eventCount`, `traceCount`) and emits full `getRunDetail()` snapshots whenever state or counts change, closing after sending a terminal snapshot (`completed`, `failed`, `cancelled`).
- Frontend `buildTimelineGroups()` (`web/src/timeline.ts`) preserves the authoritative `id ASC` array order and groups only contiguous events sharing `(step_id, attempt_number, iteration_index)`.

---

## 11. Fan-Out & Continuation

- `forEachHandler` (`src/handlers/for_each.ts`) inserts N `for_each_iteration` child rows via batched `unnest()` (`ON CONFLICT DO NOTHING`) and parks the parent at `awaiting_children`.
- As children finish, workers call `runContinuation()` (`src/continuation.ts`), and `finalizerSweep()` (`src/sweeps.ts`) catches any dropped continuation pokes. When all children are terminal, `runContinuation()` aggregates outputs and calls `advance()`.

---

## 12. Agent Traces & Tool Execution

- `agentHandler` (`src/handlers/agent.ts`) enqueues a single `agent_run` child row.
- `runAgentSim()` (`src/agent-sim.ts`) executes simulated reasoning/tool steps, writing idempotent `agent_traces` blocks (`thought`, `tool_use`, `tool_result`, `answer`) and appending to `agent_tool_ledger`. On worker crash and reclaim, the replacement worker reads prior `agent_traces` and resumes at the next uncompleted iteration.
