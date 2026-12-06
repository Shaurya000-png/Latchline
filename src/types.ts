// ============================================================================
// Shared types. Kept deliberately small: the discriminated unions here ARE the
// architecture — the seam between the generic engine and type-specific
// handlers is a five-variant return type, nothing more.
// ============================================================================

/** One step in a workflow plan (the JSON snapshotted onto the run). */
export interface StepDef {
  id: string;
  type: "task" | "for_each" | "approval" | "agent";
  depends_on?: string[];
  /** 'stop' (default): a failed step halts the run. 'continue': keep going. */
  on_failure?: "stop" | "continue";

  // task
  /** Name of a registered task function. */
  task?: string;
  /** Static input; strings support {{steps.<id>.output.<path>}} templates. */
  input?: unknown;

  // for_each
  /** Template resolving to an array — one worker child per element. */
  items?: string;
  /** Task each fan-out child runs (on the worker pool). */
  item_task?: string;

  // agent
  /** Goal for the simulated agent. */
  goal?: string;
  /** The agent's scripted iterations (stands in for LLM calls). */
  script?: AgentScriptStep[];
}

export interface AgentScriptStep {
  tool: string;
  arg: string;
  /** Simulated model latency for this iteration (ms). */
  thinking_ms?: number;
}

export interface WorkflowPlan {
  steps: StepDef[];
}

export type RunStatus =
  | "running"
  | "continuing"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type StepStatus =
  | "queued"
  | "claimed"
  | "running"
  | "awaiting_children"
  | "awaiting_approval"
  | "succeeded"
  | "failed"
  | "skipped"
  | "cancelled"
  | "dead_letter";

export interface WorkflowRunRow {
  id: string;
  owner_id: string | null;
  name: string;
  plan: WorkflowPlan;
  status: RunStatus;
  current_step_id: string | null;
  error_message: string | null;
  error_step_id: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

export interface StepExecutionRow {
  id: string; // bigint comes back as string from pg
  run_id: string;
  step_id: string;
  step_type: string;
  iteration_index: number;
  attempt_number: number;
  status: StepStatus;
  input: unknown;
  output: unknown;
  error: string | null;
  metadata: Record<string, unknown>;
  retries: number;
  available_after: Date;
  claimed_by: string | null;
  lease_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

// ----------------------------------------------------------------------------
// The handler seam. A handler owns only type-specific work and returns one of
// five signals; the wrapper (engine.ts) owns everything generic — checkpoint
// writes, run-state transitions, halt-vs-continue policy. A handler NEVER
// writes workflow_runs. That single rule is what makes new step types a new
// file instead of a new branch through the orchestrator.
// ----------------------------------------------------------------------------
export type HandlerResult =
  | { signal: "completed"; output?: unknown }
  | { signal: "failed"; error: string }
  | { signal: "skipped"; reason?: string }
  /** Park at awaiting_approval; a human resume re-enters the engine. */
  | { signal: "paused" }
  /** Children were enqueued; the handler parked its own row. The run waits. */
  | { signal: "continuing" };

export interface HandlerContext {
  db: import("./db.js").Db;
  runId: string;
  step: StepDef;
  /** The step's live 'running' checkpoint row (Site 1). */
  stepRow: StepExecutionRow;
  /** step.input with {{steps.*}} templates resolved. */
  resolvedInput: unknown;
  /** Terminal outputs of upstream steps, keyed by step id. */
  stepOutputs: Map<string, unknown>;
}

export interface StepHandler {
  type: StepDef["type"];
  execute(ctx: HandlerContext): Promise<HandlerResult>;
}
