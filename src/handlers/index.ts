// The handler registry. The ENTIRE extension surface for a new step type is
// one new file + one line in this array. The wrapper dispatches by step_type
// and knows nothing about what any handler does — which is how an AI agent
// harness later plugged into this engine without touching the orchestrator.
import type { StepDef, StepHandler } from "../types.js";
import { taskHandler } from "./task.js";
import { forEachHandler } from "./for_each.js";
import { approvalHandler } from "./approval.js";
import { agentHandler } from "./agent.js";

const handlers: StepHandler[] = [
  taskHandler,
  forEachHandler,
  approvalHandler,
  agentHandler,
];

const byType = new Map(handlers.map((h) => [h.type, h]));

export function resolveHandler(step: StepDef): StepHandler {
  const handler = byType.get(step.type);
  if (!handler) throw new Error(`no handler registered for step_type: ${step.type}`);
  return handler;
}
