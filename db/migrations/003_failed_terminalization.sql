-- Forward-only migration: terminalize outstanding sibling step executions
-- when a workflow run transitions to 'failed', guard against late inserts into
-- terminal runs, and prevent claim_jobs from claiming rows of terminal runs.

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

drop trigger if exists trg_guard_step_execution_insert on step_executions;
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
