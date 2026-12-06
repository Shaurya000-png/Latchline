// Kahn's algorithm, peeled into levels. Level 0 = steps with no unmet
// dependencies; each subsequent level depends only on earlier levels. The
// engine walks levels in order and runs every step within a level
// concurrently. Boring on purpose — the interesting durability machinery is
// everywhere else, and the topology math should stay trivially auditable.
import type { StepDef, WorkflowPlan } from "./types.js";

export function computeLevels(plan: WorkflowPlan): StepDef[][] {
  const steps = plan.steps;
  const byId = new Map<string, StepDef>();
  for (const s of steps) {
    if (byId.has(s.id)) throw new Error(`duplicate step id: ${s.id}`);
    byId.set(s.id, s);
  }
  for (const s of steps) {
    for (const dep of s.depends_on ?? []) {
      if (!byId.has(dep)) throw new Error(`step ${s.id} depends on unknown step: ${dep}`);
    }
  }

  const remaining = new Map<string, Set<string>>(
    steps.map((s) => [s.id, new Set(s.depends_on ?? [])]),
  );
  const levels: StepDef[][] = [];
  const placed = new Set<string>();

  while (placed.size < steps.length) {
    const level = steps.filter((s) => {
      if (placed.has(s.id)) return false;
      const deps = remaining.get(s.id)!;
      return [...deps].every((d) => placed.has(d));
    });
    if (level.length === 0) {
      const stuck = steps.filter((s) => !placed.has(s.id)).map((s) => s.id);
      throw new Error(`cycle detected among steps: ${stuck.join(", ")}`);
    }
    for (const s of level) placed.add(s.id);
    levels.push(level);
  }
  return levels;
}
