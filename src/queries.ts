// ============================================================================
// Read-only query helpers (read models) for the Latchline API & UI.
// Strictly SELECT-only; never mutates workflow_runs or step_executions.
// ============================================================================
import type { Db } from "./db.js";
import { getRun, getStepRows, pickCurrentAttempts } from "./state.js";
import type { RunStatus, StepExecutionRow, WorkflowRunRow } from "./types.js";

export interface StepExecutionEventRow {
  id: string;
  step_execution_id: string;
  run_id: string;
  step_id: string;
  iteration_index: number;
  attempt_number: number;
  event_type: string;
  claimed_by: string | null;
  created_at: Date;
}

export interface AgentTraceRow {
  id: string;
  run_id: string;
  step_id: string;
  attempt_number: number;
  iteration: number;
  block_index: number;
  block_type: "thought" | "tool_use" | "tool_result" | "answer";
  content: Record<string, unknown>;
  created_at: Date;
}

export interface SideEffectRow {
  id: string;
  run_id: string;
  step_id: string;
  iteration_index: number;
  idempotency_key: string;
  payload: unknown;
  created_at: Date;
}

export interface RunDetail {
  run: WorkflowRunRow;
  currentSteps: StepExecutionRow[];
  allSteps: StepExecutionRow[];
  events: StepExecutionEventRow[];
  traces: AgentTraceRow[];
  sideEffects: SideEffectRow[];
}

export async function listRuns(
  db: Db,
  opts: { status?: RunStatus; ownerId?: string; limit?: number; offset?: number } = {},
): Promise<{ runs: WorkflowRunRow[]; total: number }> {
  const rawLimit = opts.limit ?? 50;
  const rawOffset = opts.offset ?? 0;
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50;
  const offset = Number.isInteger(rawOffset) ? Math.max(rawOffset, 0) : 0;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (opts.ownerId !== undefined) {
    params.push(opts.ownerId);
    conditions.push(`owner_id = $${params.length}`);
  }
  if (opts.status) {
    params.push(opts.status);
    conditions.push(`status = $${params.length}`);
  }

  const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
  const listParams = [...params, limit, offset];
  const limitParam = `$${params.length + 1}`;
  const offsetParam = `$${params.length + 2}`;

  const [rowsRes, countRes] = await Promise.all([
    db.query(
      `select * from workflow_runs ${where} order by created_at desc limit ${limitParam} offset ${offsetParam}`,
      listParams,
    ),
    db.query(`select count(*)::int as n from workflow_runs ${where}`, params),
  ]);
  return {
    runs: rowsRes.rows as WorkflowRunRow[],
    total: Number(countRes.rows[0]?.n ?? 0),
  };
}

export async function getRunEvents(
  db: Db,
  runId: string,
  afterId?: string,
): Promise<StepExecutionEventRow[]> {
  if (afterId) {
    const res = await db.query(
      `select * from step_execution_events where run_id = $1 and id > $2 order by id asc`,
      [runId, afterId],
    );
    return res.rows as StepExecutionEventRow[];
  }
  const res = await db.query(
    `select * from step_execution_events where run_id = $1 order by id asc`,
    [runId],
  );
  return res.rows as StepExecutionEventRow[];
}

export async function getRunTraces(
  db: Db,
  runId: string,
  stepId?: string,
): Promise<AgentTraceRow[]> {
  if (stepId) {
    const res = await db.query(
      `select * from agent_traces
       where run_id = $1 and step_id = $2
       order by attempt_number asc, iteration asc, block_index asc`,
      [runId, stepId],
    );
    return res.rows as AgentTraceRow[];
  }
  const res = await db.query(
    `select * from agent_traces
     where run_id = $1
     order by step_id asc, attempt_number asc, iteration asc, block_index asc`,
    [runId],
  );
  return res.rows as AgentTraceRow[];
}

export async function getRunSideEffects(db: Db, runId: string): Promise<SideEffectRow[]> {
  const res = await db.query(
    `select * from side_effects where run_id = $1 order by created_at asc, id asc`,
    [runId],
  );
  return res.rows as SideEffectRow[];
}

export async function getRunDetail(
  db: Db,
  runId: string,
  ownerId?: string,
): Promise<RunDetail | null> {
  const run = await getRun(db, runId, ownerId);
  if (!run) return null;

  const [allSteps, events, traces, sideEffects] = await Promise.all([
    getStepRows(db, runId),
    getRunEvents(db, runId),
    getRunTraces(db, runId),
    getRunSideEffects(db, runId),
  ]);

  return {
    run,
    currentSteps: pickCurrentAttempts(allSteps),
    allSteps,
    events,
    traces,
    sideEffects,
  };
}

export async function getRunStreamCursor(
  db: Db,
  runId: string,
  ownerId?: string,
): Promise<{ status: RunStatus; updatedAt: string; eventCount: number; traceCount: number } | null> {
  const run = await getRun(db, runId, ownerId);
  if (!run) return null;

  const [evRes, trRes] = await Promise.all([
    db.query(`select count(*)::int as n from step_execution_events where run_id = $1`, [runId]),
    db.query(`select count(*)::int as n from agent_traces where run_id = $1`, [runId]),
  ]);

  return {
    status: run.status,
    updatedAt: run.updated_at.toISOString(),
    eventCount: Number(evRes.rows[0]?.n ?? 0),
    traceCount: Number(trRes.rows[0]?.n ?? 0),
  };
}

export async function getSystemStats(
  db: Db,
  ownerId?: string,
): Promise<{
  runsByStatus: Record<string, number>;
  activeWorkers: string[];
  totalSideEffects: number;
}> {
  const statusQuery =
    ownerId !== undefined
      ? db.query(
          `select status, count(*)::int as n from workflow_runs where owner_id = $1 group by status`,
          [ownerId],
        )
      : db.query(`select status, count(*)::int as n from workflow_runs group by status`);

  const fxQuery =
    ownerId !== undefined
      ? db.query(
          `select count(*)::int as n from side_effects se
           join workflow_runs wr on wr.id = se.run_id
           where wr.owner_id = $1`,
          [ownerId],
        )
      : db.query(`select count(*)::int as n from side_effects`);

  const [statusRes, workersRes, fxRes] = await Promise.all([
    statusQuery,
    db.query(
      `select distinct claimed_by from step_executions
       where status in ('claimed','running') and claimed_by is not null
         and (lease_expires_at is null or lease_expires_at > now())
       order by claimed_by`,
    ),
    fxQuery,
  ]);

  const runsByStatus: Record<string, number> = {};
  for (const r of statusRes.rows as { status: string; n: number }[]) {
    runsByStatus[r.status] = Number(r.n);
  }
  return {
    runsByStatus,
    activeWorkers: (workersRes.rows as { claimed_by: string }[]).map((r) => r.claimed_by),
    totalSideEffects: Number(fxRes.rows[0]?.n ?? 0),
  };
}
