-- Forward-only migration: drop redundant indexes that caused write amplification.
-- 1. idx_step_executions_run_step_attempt is covered by uniq_step_execution_natural_key
--    leading columns (run_id, step_id) and never selected by Postgres.
-- 2. idx_workflow_runs_created is superseded by idx_workflow_runs_owner_created
--    (authenticated API) and idx_workflow_runs_status_created (sweeps).
-- Executed outside a transaction block by db/migrate.ts for CONCURRENTLY safety.
drop index concurrently if exists idx_step_executions_run_step_attempt;
drop index concurrently if exists idx_workflow_runs_created;
