-- ============================================================================
-- durable-workflow-engine — schema
--
-- The thesis in one sentence: Postgres is the SOLE state store. Every claim,
-- lease, status transition, and audit event is a durable row. A crashed worker
-- loses nothing, because its state was never in the worker — it was always
-- here.
--
-- Four ideas to read for:
--   1. The run snapshots its plan at creation      (workflow_runs.plan)
--   2. Steps are append-only across retries        (the 5-column natural key)
--   3. The queue is just rows + row locks          (claim_jobs, SKIP LOCKED)
--   4. Recovery is a timestamp, not a heartbeat    (lease_expires_at + reclaim)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- workflow_runs — one row per execution. The run-level state machine.
--
-- `plan` is the load-bearing column: the full DAG definition is SNAPSHOTTED
-- onto the run at creation, and every later read resolves steps from the run,
-- never from a definitions table. Why: if a definition can be edited while a
-- run is in flight, the run mutates mid-execution into a hybrid of two
-- versions — silently. (Failure Museum #2. Learned in production.)
-- ----------------------------------------------------------------------------
create table workflow_runs (
  id            uuid primary key default gen_random_uuid(),
  owner_id      text,
  name          text not null,
  plan          jsonb not null,
  status        text not null default 'running'
                check (status in ('running','continuing','awaiting_approval',
                                  'completed','failed','cancelled')),
  current_step_id text,
  error_message text,
  error_step_id text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  completed_at  timestamptz
);

-- ----------------------------------------------------------------------------
-- step_executions — one row per step PER ATTEMPT. The engine's save points,
-- and simultaneously its job queue.
--
-- The 5-column natural key is the most load-bearing line in the schema:
--
--   unique (run_id, step_id, iteration_index, attempt_number, step_type)
--
-- * attempt_number:  a retry writes a NEW row at attempt N+1. The engine never
--                    updates a row in place across attempts — old attempts stay
--                    as an audit trail. (Museum #4: the retry that erased
--                    history.)
-- * iteration_index: fan-out children of one step (item 0..N-1) share the
--                    parent's step_id and differ by iteration.
-- * step_type:       a fan-out PARENT and its first CHILD share
--                    (step_id, iteration 0). Only step_type distinguishes
--                    them. Drop it from the key and dedup silently corrupts.
--
-- The same table is the queue: a child row at status='queued' IS the job.
-- There is no separate jobs table to drift out of sync with step state.
-- ----------------------------------------------------------------------------
create table step_executions (
  id               bigint generated always as identity primary key,
  run_id           uuid not null references workflow_runs(id) on delete cascade,
  step_id          text not null,
  step_type        text not null,
  iteration_index  int  not null default 0,
  attempt_number   int  not null default 1,
  status           text not null default 'queued'
                   check (status in ('queued','claimed','running',
                                     'awaiting_children','awaiting_approval',
                                     'succeeded','failed','skipped',
                                     'cancelled','dead_letter')),
  input            jsonb,
  output           jsonb,
  error            text,
  metadata         jsonb not null default '{}'::jsonb,

  -- queue mechanics (only meaningful for worker-executed rows)
  retries          int  not null default 0,
  available_after  timestamptz not null default now(),
  claimed_by       text,
  lease_expires_at timestamptz,

  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),

  constraint uniq_step_execution_natural_key
    unique (run_id, step_id, iteration_index, attempt_number, step_type),

  -- Size guard, database edition: bulk payloads do NOT belong in state rows.
  -- Steps pass references (the claim-check pattern); big data lives in its own
  -- table (see agent_traces) or external storage. (Museum #5: the step output
  -- that took down the database.)
  constraint step_output_size_guard
    check (pg_column_size(output) < 262144),
  constraint step_input_size_guard
    check (pg_column_size(input) < 262144)
);

-- The queue's hot path: "give me claimable work in FIFO order without sorting."
create index idx_step_executions_claimable
  on step_executions (created_at, available_after)
  where status = 'queued'
    and step_type in ('for_each_iteration','agent_run');

-- Lease reclaim's hot path: "whose lease expired?"
create index idx_step_executions_leases
  on step_executions (lease_expires_at)
  where lease_expires_at is not null
    and status in ('claimed','running');

create index idx_step_executions_run on step_executions (run_id);
create index idx_workflow_runs_status_created on workflow_runs (status, created_at desc);
create index idx_workflow_runs_owner_created on workflow_runs (owner_id, created_at desc);

-- ----------------------------------------------------------------------------
-- step_execution_events — append-only forensic log, emitted by trigger.
--
-- Never authoritative, never read by the engine — it exists so that when
-- something goes wrong at 3am you can replay exactly what happened, in order,
-- without instrumenting anything. The trigger means no code path can forget
-- to emit.
-- ----------------------------------------------------------------------------
create table step_execution_events (
  id                 bigint generated always as identity primary key,
  step_execution_id  bigint not null,
  run_id             uuid not null,
  step_id            text not null,
  iteration_index    int not null,
  attempt_number     int not null,
  event_type         text not null,
  claimed_by         text,
  created_at         timestamptz not null default now()
);

create index idx_events_run on step_execution_events (run_id, id);

create or replace function emit_step_execution_event() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    insert into step_execution_events
      (step_execution_id, run_id, step_id, iteration_index, attempt_number,
       event_type, claimed_by)
    values
      (new.id, new.run_id, new.step_id, new.iteration_index, new.attempt_number,
       new.status, new.claimed_by);
  end if;
  return new;
end $$;

create trigger trg_emit_step_execution_event
  after insert or update on step_executions
  for each row execute function emit_step_execution_event();

-- ----------------------------------------------------------------------------
-- side_effects — the exactly-once proof table for the chaos demo.
--
-- Honest framing (see docs/03): a queue with leases gives you AT-LEAST-ONCE
-- execution — a worker can die after doing the work but before recording it,
-- and the retry does the work again. Exactly-once SIDE EFFECTS come from
-- idempotency keys at the effect boundary: the key excludes attempt_number,
-- so a re-execution of the same logical step collides and no-ops.
--
-- The chaos demo kills workers mid-run and then asserts count(*) here equals
-- the number of logical items. That assertion is the whole point of the repo.
-- ----------------------------------------------------------------------------
create table side_effects (
  id               bigint generated always as identity primary key,
  run_id           uuid not null,
  step_id          text not null,
  iteration_index  int not null default 0,
  idempotency_key  text not null unique,
  payload          jsonb,
  created_at       timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- agent_traces — the agent's flight recorder.
--
-- Two different tables play two different roles at two different grains:
--   step_executions = SAVE POINTS. Coarse. What the engine can retry.
--   agent_traces    = FLIGHT RECORDER. Fine. Everything the agent thought
--                     and did, one row per block.
--
-- The engine cannot "resume from trace #87" — but a reclaimed agent can
-- REBUILD its working memory by reading its own traces back (rehydration),
-- and continue at the last completed iteration instead of iteration 0.
-- The natural key makes trace writes idempotent under re-entry, which is
-- exactly what rehydration requires.
-- ----------------------------------------------------------------------------
create table agent_traces (
  id              bigint generated always as identity primary key,
  run_id          uuid not null references workflow_runs(id) on delete cascade,
  step_id         text not null,
  attempt_number  int not null default 1,
  iteration       int not null,
  block_index     int not null,
  block_type      text not null
                  check (block_type in ('thought','tool_use','tool_result','answer')),
  content         jsonb not null,
  created_at      timestamptz not null default now(),

  constraint uniq_agent_trace_natural_key
    unique (run_id, step_id, attempt_number, iteration, block_index)
);

-- ----------------------------------------------------------------------------
-- agent_tool_ledger — the at-least-once witness for agent tool execution.
--
-- agent_traces is deliberately idempotent (re-writing a block no-ops), which
-- makes REPEATED work durably invisible: an agent that wrongly restarted at
-- iteration 0 would produce identical traces. This ledger is the opposite —
-- every ACTUAL tool execution appends a row, no unique key, no dedup. If the
-- agent ran 6 iterations exactly once, the ledger holds exactly 6 rows; a
-- broken rehydration shows up as extra rows. The chaos-agent test asserts on
-- this table precisely because the trace table cannot betray that bug.
-- ----------------------------------------------------------------------------
create table agent_tool_ledger (
  id              bigint generated always as identity primary key,
  run_id          uuid not null,
  step_id         text not null,
  attempt_number  int not null default 1,
  iteration       int not null,
  executed_at     timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- claim_jobs — the entire coordination layer, in one statement.
--
-- SELECT ... FOR UPDATE SKIP LOCKED atomically flips up to batch_size queued
-- rows to claimed, stamps the worker's identity and a lease deadline. Two
-- workers racing the same row: one gets it, the other skips past — no lock
-- manager, no broker, no fencing service. Postgres row locks ARE the
-- coordination layer.
--
-- Only worker step types are claimable. Parent/inline rows never enter the
-- queue path, so a misbehaving worker can't steal an orchestrator-owned step.
-- ----------------------------------------------------------------------------
create or replace function claim_jobs(
  p_worker_id     text,
  p_batch_size    int default 2,
  p_lease_seconds int default 60
) returns setof step_executions
language sql as $$
  update step_executions se
  set status           = 'running',
      claimed_by       = p_worker_id,
      lease_expires_at = now() + make_interval(secs => p_lease_seconds),
      updated_at       = now()
  where se.id in (
    select q.id
    from step_executions q
    join workflow_runs wr on wr.id = q.run_id
    where q.status = 'queued'
      and q.step_type in ('for_each_iteration','agent_run')
      and q.available_after <= now()
      and wr.status not in ('completed','failed','cancelled')
    order by q.created_at
    limit p_batch_size
    for update of q skip locked
  )
  returning se.*;
$$;

-- ----------------------------------------------------------------------------
-- reclaim_expired — dead-worker recovery. Runs on a timer (the "cron fabric").
--
-- A worker that died still owns rows — but ownership was always time-boxed.
-- When the lease expires: requeue with backoff (a new worker will re-execute;
-- idempotency keys make that safe) or dead-letter when retries are exhausted.
--
-- Also sweeps ORCHESTRATOR-executed rows (claimed_by is null) stuck at
-- 'running': those have no lease, so staleness is judged by updated_at. This
-- covers "the orchestrator process itself died mid-step."
-- ----------------------------------------------------------------------------
create or replace function reclaim_expired(
  p_max_retries          int default 3,
  p_backoff_seconds      int default 2,
  p_inline_stale_seconds int default 30
) returns table (requeued_count bigint, dead_lettered_count bigint)
language plpgsql as $$
declare
  v_requeued bigint;
  v_dead     bigint;
begin
  with expired as (
    select id, retries from step_executions
    where status in ('claimed','running')
      and (
        (lease_expires_at is not null and lease_expires_at < now())
        or
        (claimed_by is null and status = 'running'
          and updated_at < now() - make_interval(secs => p_inline_stale_seconds))
      )
    for update skip locked
  ),
  requeued as (
    update step_executions se
    set status = 'queued',
        retries = se.retries + 1,
        claimed_by = null,
        lease_expires_at = null,
        available_after = now() + make_interval(
          secs => p_backoff_seconds * power(2, least(se.retries, 6))::int),
        updated_at = now()
    from expired e
    where se.id = e.id and e.retries < p_max_retries
    returning se.id
  ),
  deadlettered as (
    update step_executions se
    set status = 'dead_letter',
        error = coalesce(se.error, 'lease expired; retries exhausted'),
        claimed_by = null,
        lease_expires_at = null,
        updated_at = now()
    from expired e
    where se.id = e.id and e.retries >= p_max_retries
    returning se.id
  )
  select (select count(*) from requeued), (select count(*) from deadlettered)
  into v_requeued, v_dead;

  return query select v_requeued, v_dead;
end $$;

-- ----------------------------------------------------------------------------
-- cascade_cancel — cancellation is a run-level fact that fans out by trigger.
--
-- Cancel flips ONE row (the run); this trigger propagates 'cancelled' onto
-- every non-terminal step row. Workers don't poll for cancellation — their
-- terminal UPDATEs are guarded (`where status in ('claimed','running')`), so
-- a cancelled row simply no-ops the worker's write. The database enforces
-- the cancel; the worker just discovers it.
-- ----------------------------------------------------------------------------
create or replace function guard_step_execution_insert() returns trigger
language plpgsql as $$
declare
  v_run_status text;
begin
  select status into v_run_status
  from workflow_runs
  where id = new.run_id
  for share;

  if v_run_status in ('completed', 'failed', 'cancelled') then
    return null;
  end if;
  return new;
end $$;

create trigger trg_guard_step_execution_insert
  before insert on step_executions
  for each row execute function guard_step_execution_insert();

create or replace function cascade_cancel_step_executions() returns trigger
language plpgsql as $$
begin
  if new.status in ('cancelled', 'failed') and old.status is distinct from new.status then
    update step_executions
    set status = 'cancelled',
        claimed_by = null,
        lease_expires_at = null,
        updated_at = now()
    where run_id = new.id
      and status in ('queued','claimed','running',
                     'awaiting_children','awaiting_approval');
  end if;
  return new;
end $$;

create trigger trg_cascade_cancel
  after update on workflow_runs
  for each row execute function cascade_cancel_step_executions();
