import { computeLevels } from "../dag.js";
import { hasTask } from "../task-registry.js";
import type { StepDef, WorkflowPlan } from "../types.js";

export const PLAN_LIMITS = {
  maxSteps: 25,
  maxNameLength: 128,
  maxStepIdLength: 64,
  maxFanOut: 100,
  maxGeneratedItems: 100,
  maxCumulativeTasks: 250,
  maxAgentScriptSteps: 20,
  maxAgentThinkingMs: 5_000,
  maxStringFieldLength: 500,
} as const;

export const ALLOWED_STEP_TYPES = new Set(["task", "for_each", "approval", "agent"]);
export const ALLOWED_AGENT_TOOLS = new Set([
  "list_documents",
  "search_documents",
  "read_document",
  "evaluate_math",
]);

const ITEMS_REF_RE = /^\{\{\s*steps\.([\w-]+)\.output\.items\s*\}\}$/;

export class PlanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanValidationError";
  }
}

export function validateWorkflowPlan(name: unknown, plan: unknown): { name: string; plan: WorkflowPlan } {
  if (typeof name !== "string" || !name.trim()) {
    throw new PlanValidationError("name must be a non-empty string");
  }
  const trimmedName = name.trim();
  if (trimmedName.length > PLAN_LIMITS.maxNameLength) {
    throw new PlanValidationError(`name must be at most ${PLAN_LIMITS.maxNameLength} characters`);
  }

  if (!plan || typeof plan !== "object" || !Array.isArray((plan as WorkflowPlan).steps)) {
    throw new PlanValidationError("plan.steps must be an array");
  }
  const rawSteps = (plan as WorkflowPlan).steps;
  if (rawSteps.length === 0) {
    throw new PlanValidationError("plan.steps must not be empty");
  }
  if (rawSteps.length > PLAN_LIMITS.maxSteps) {
    throw new PlanValidationError(`plan.steps exceeds maximum of ${PLAN_LIMITS.maxSteps} steps`);
  }

  for (const s of rawSteps) {
    if (!s || typeof s !== "object") {
      throw new PlanValidationError("each step must be an object");
    }
    if (typeof s.id !== "string" || !s.id.trim() || s.id.length > PLAN_LIMITS.maxStepIdLength) {
      throw new PlanValidationError(`invalid step id (must be 1..${PLAN_LIMITS.maxStepIdLength} chars)`);
    }
    if (!ALLOWED_STEP_TYPES.has(s.type)) {
      throw new PlanValidationError(`step ${s.id}: invalid step type "${String(s.type)}"`);
    }
    if (s.on_failure !== undefined && s.on_failure !== "stop" && s.on_failure !== "continue") {
      throw new PlanValidationError(`step ${s.id}: invalid on_failure policy`);
    }
    if (
      s.depends_on !== undefined &&
      (!Array.isArray(s.depends_on) || !s.depends_on.every((d) => typeof d === "string"))
    ) {
      throw new PlanValidationError(`step ${s.id}: depends_on must be an array of step ids`);
    }
  }

  const typedPlan = plan as WorkflowPlan;
  try {
    computeLevels(typedPlan);
  } catch (err) {
    throw new PlanValidationError(err instanceof Error ? err.message : "invalid workflow DAG");
  }

  // Track static make_items counts so downstream for_each steps can be bounded.
  const generatedCounts = new Map<string, number>();
  let cumulativeQueuedTasks = 0;

  for (const step of typedPlan.steps) {
    cumulativeQueuedTasks += validateStep(step, generatedCounts);
    if (cumulativeQueuedTasks > PLAN_LIMITS.maxCumulativeTasks) {
      throw new PlanValidationError(
        `cumulative queued tasks (${cumulativeQueuedTasks}) exceeds maximum of ${PLAN_LIMITS.maxCumulativeTasks}`,
      );
    }
  }

  return { name: trimmedName, plan: typedPlan };
}

function validateStep(step: StepDef, generatedCounts: Map<string, number>): number {
  switch (step.type) {
    case "task": {
      if (typeof step.task !== "string" || !step.task.trim()) {
        throw new PlanValidationError(`step ${step.id}: task name is required`);
      }
      if (!hasTask(step.task)) {
        throw new PlanValidationError(`step ${step.id}: unknown task "${step.task}"`);
      }
      if (step.task === "make_items") {
        const input = step.input as { count?: unknown } | undefined;
        if (
          !input ||
          typeof input !== "object" ||
          typeof input.count !== "number" ||
          !Number.isInteger(input.count) ||
          input.count < 0 ||
          input.count > PLAN_LIMITS.maxGeneratedItems
        ) {
          throw new PlanValidationError(
            `step ${step.id}: make_items count must be an integer between 0 and ${PLAN_LIMITS.maxGeneratedItems}`,
          );
        }
        generatedCounts.set(step.id, input.count);
      }
      return 1;
    }

    case "for_each": {
      if (typeof step.items !== "string" || !step.items.trim()) {
        throw new PlanValidationError(`step ${step.id}: for_each requires items template`);
      }
      if (typeof step.item_task !== "string" || !step.item_task.trim()) {
        throw new PlanValidationError(`step ${step.id}: for_each requires item_task`);
      }
      if (!hasTask(step.item_task)) {
        throw new PlanValidationError(`step ${step.id}: unknown item_task "${step.item_task}"`);
      }
      const match = step.items.match(ITEMS_REF_RE);
      if (match) {
        const sourceId = match[1]!;
        const count = generatedCounts.get(sourceId);
        if (count !== undefined) {
          if (count > PLAN_LIMITS.maxFanOut) {
            throw new PlanValidationError(
              `step ${step.id}: fan-out (${count}) exceeds maximum of ${PLAN_LIMITS.maxFanOut}`,
            );
          }
          return count;
        }
      }
      // Conservative upper bound if source count is dynamic/unknown at submission time.
      return PLAN_LIMITS.maxFanOut;
    }

    case "approval":
      return 0;

    case "agent": {
      if (
        typeof step.goal !== "string" ||
        !step.goal.trim() ||
        step.goal.length > PLAN_LIMITS.maxStringFieldLength
      ) {
        throw new PlanValidationError(
          `step ${step.id}: agent goal must be a non-empty string (max ${PLAN_LIMITS.maxStringFieldLength} chars)`,
        );
      }
      if (!Array.isArray(step.script) || step.script.length === 0) {
        throw new PlanValidationError(`step ${step.id}: agent script must be a non-empty array`);
      }
      if (step.script.length > PLAN_LIMITS.maxAgentScriptSteps) {
        throw new PlanValidationError(
          `step ${step.id}: agent script exceeds maximum of ${PLAN_LIMITS.maxAgentScriptSteps} actions`,
        );
      }
      for (let i = 0; i < step.script.length; i++) {
        const action = step.script[i];
        if (!action || typeof action !== "object") {
          throw new PlanValidationError(`step ${step.id}: script[${i}] must be an object`);
        }
        if (typeof action.tool !== "string" || !ALLOWED_AGENT_TOOLS.has(action.tool)) {
          throw new PlanValidationError(
            `step ${step.id}: script[${i}] has disallowed tool "${String(action.tool)}"`,
          );
        }
        if (
          typeof action.arg !== "string" ||
          !action.arg.trim() ||
          action.arg.length > PLAN_LIMITS.maxStringFieldLength
        ) {
          throw new PlanValidationError(
            `step ${step.id}: script[${i}].arg must be a non-empty string (max ${PLAN_LIMITS.maxStringFieldLength} chars)`,
          );
        }
        if (action.thinking_ms !== undefined) {
          if (
            typeof action.thinking_ms !== "number" ||
            !Number.isFinite(action.thinking_ms) ||
            action.thinking_ms < 0 ||
            action.thinking_ms > PLAN_LIMITS.maxAgentThinkingMs
          ) {
            throw new PlanValidationError(
              `step ${step.id}: script[${i}].thinking_ms must be between 0 and ${PLAN_LIMITS.maxAgentThinkingMs}`,
            );
          }
        }
      }
      return step.script.length;
    }
  }
}
