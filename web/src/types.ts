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

export interface StepDef {
  id: string;
  type: "task" | "for_each" | "approval" | "agent";
  depends_on?: string[];
  on_failure?: "stop" | "continue";
  task?: string;
  input?: unknown;
  items?: string;
  item_task?: string;
  goal?: string;
  script?: { tool: string; arg: string; thinking_ms?: number }[];
}

export interface WorkflowPlan {
  steps: StepDef[];
}

export interface WorkflowRunRow {
  id: string;
  owner_id?: string | null;
  name: string;
  plan: WorkflowPlan;
  status: RunStatus;
  current_step_id: string | null;
  error_message: string | null;
  error_step_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface StepExecutionRow {
  id: string;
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
  available_after: string;
  claimed_by: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StepExecutionEventRow {
  id: string;
  step_execution_id: string;
  run_id: string;
  step_id: string;
  iteration_index: number;
  attempt_number: number;
  event_type: string;
  claimed_by: string | null;
  created_at: string;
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
  created_at: string;
}

export interface SideEffectRow {
  id: string;
  run_id: string;
  step_id: string;
  iteration_index: number;
  idempotency_key: string;
  payload: unknown;
  created_at: string;
}

export interface RunDetail {
  run: WorkflowRunRow;
  currentSteps: StepExecutionRow[];
  allSteps: StepExecutionRow[];
  events: StepExecutionEventRow[];
  traces: AgentTraceRow[];
  sideEffects: SideEffectRow[];
}

export interface WorkflowPreset {
  id: string;
  name: string;
  description: string;
  plan: WorkflowPlan;
}

export interface SystemStats {
  runsByStatus: Record<string, number>;
  activeWorkers: string[];
  totalSideEffects: number;
}
