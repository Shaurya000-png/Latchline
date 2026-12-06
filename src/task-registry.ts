// ============================================================================
// Task registry — the application seam.
//
// The engine knows nothing about what work IS; it orchestrates named tasks.
// Applications register task functions at startup (both the orchestrator
// process and every worker process import the same registrations, so any
// process can execute any task).
//
// `TaskContext.effect` is the idempotency helper: it records a side effect
// keyed WITHOUT attempt_number, so when the queue re-executes a step after a
// crash (at-least-once delivery), the effect itself lands exactly once.
// ============================================================================
import type { Db } from "./db.js";

export interface TaskContext {
  db: Db;
  runId: string;
  stepId: string;
  iterationIndex: number;
  attemptNumber: number;
  /** Queue-level retry count for worker-executed rows (0 on first execution). */
  retries: number;
  /**
   * Record a side effect exactly once per logical step (run + step + index),
   * across any number of attempts. Returns true if this call actually inserted
   * (false = an earlier attempt already did the work).
   *
   * A task with SEVERAL distinct effects must name them — the optional `name`
   * folds into the idempotency key. Without it, a second effect() call in the
   * same step collides with the first and is silently dropped.
   */
  effect(payload: unknown, name?: string): Promise<boolean>;
}

export type TaskFn = (input: unknown, ctx: TaskContext) => Promise<unknown>;

const registry = new Map<string, TaskFn>();

export function registerTask(name: string, fn: TaskFn): void {
  if (registry.has(name)) throw new Error(`task already registered: ${name}`);
  registry.set(name, fn);
}

export function getTask(name: string): TaskFn {
  const fn = registry.get(name);
  if (!fn) throw new Error(`unknown task: ${name}`);
  return fn;
}

export function hasTask(name: string): boolean {
  return registry.has(name);
}

export function listTasks(): string[] {
  return [...registry.keys()].sort();
}

export function makeTaskContext(
  db: Db,
  row: {
    run_id: string;
    step_id: string;
    iteration_index: number;
    attempt_number: number;
    retries: number;
  },
): TaskContext {
  return {
    db,
    runId: row.run_id,
    stepId: row.step_id,
    iterationIndex: row.iteration_index,
    attemptNumber: row.attempt_number,
    retries: row.retries,
    async effect(payload: unknown, name?: string): Promise<boolean> {
      const key =
        `${row.run_id}:${row.step_id}:${row.iteration_index}` +
        (name ? `:${name}` : "");
      const res = await db.query(
        `insert into side_effects (run_id, step_id, iteration_index, idempotency_key, payload)
         values ($1, $2, $3, $4, $5)
         on conflict (idempotency_key) do nothing`,
        [row.run_id, row.step_id, row.iteration_index, key, JSON.stringify(payload ?? null)],
      );
      return (res.rowCount ?? 0) > 0;
    },
  };
}
