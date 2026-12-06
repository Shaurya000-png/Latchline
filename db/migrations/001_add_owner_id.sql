-- Backward-compatible migration: add owner_id to workflow_runs for
-- anonymous session ownership without touching existing workflow data.
alter table workflow_runs add column if not exists owner_id text;
create index if not exists idx_workflow_runs_owner_created
  on workflow_runs (owner_id, created_at desc);
