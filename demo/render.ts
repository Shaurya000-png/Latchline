// Console rendering for demo output. Reads ONLY from the database — the
// tables are the truth, so the display is a query, not a log replay.
import type { Db } from "../src/db.js";
import { getRun, getStepRows, pickCurrentAttempts } from "../src/state.js";
import { bold, cyan, dim, green, red, yellow } from "../src/paint.js";

const STATUS_COLOR: Record<string, (s: string) => string> = {
  succeeded: green,
  completed: green,
  running: cyan,
  claimed: cyan,
  queued: yellow,
  awaiting_children: yellow,
  awaiting_approval: yellow,
  continuing: yellow,
  failed: red,
  dead_letter: red,
  cancelled: red,
  skipped: dim,
};

export function colorStatus(status: string): string {
  return (STATUS_COLOR[status] ?? ((s: string) => s))(status);
}

const pad = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));

/** Print the run header + a table of ALL step rows (attempts included). */
export async function renderRun(db: Db, runId: string, title?: string): Promise<void> {
  const run = await getRun(db, runId);
  if (!run) return;
  const rows = await getStepRows(db, runId);
  const currentIds = new Set(pickCurrentAttempts(rows).map((r) => r.id));

  console.log();
  if (title) console.log(bold(title));
  console.log(
    `  run ${dim(runId.slice(0, 8))}  ${bold(run.name)}  -> ${colorStatus(run.status)}` +
      (run.error_message ? red(`  (${run.error_message.slice(0, 60)})`) : ""),
  );
  console.log(dim(`  ${pad("step", 14)}${pad("type", 20)}${pad("it", 4)}${pad("att", 5)}${pad("status", 19)}${pad("try", 5)}note`));
  for (const r of rows) {
    const note =
      r.error?.slice(0, 44) ??
      (r.status === "succeeded" && r.step_type === "agent_run" ? "final answer recorded" : "");
    const current = currentIds.has(r.id) ? "" : dim(" (superseded audit row)");
    // Pad BEFORE coloring — ANSI escape codes have length but no width, so
    // padding a colored string misaligns every column after it.
    const coloredStatus = (STATUS_COLOR[r.status] ?? ((s: string) => s))(pad(r.status, 19));
    console.log(
      `  ${pad(r.step_id, 14)}${pad(r.step_type, 20)}${pad(String(r.iteration_index), 4)}` +
        `${pad(String(r.attempt_number), 5)}${coloredStatus}` +
        `${pad(String(r.retries), 5)}${dim(note)}${current}`,
    );
  }
}

/** Print the agent's flight recorder for a step. */
export async function renderTraces(db: Db, runId: string, stepId: string): Promise<void> {
  const res = await db.query(
    `select attempt_number, iteration, block_index, block_type, content
     from agent_traces where run_id = $1 and step_id = $2
     order by attempt_number, iteration, block_index`,
    [runId, stepId],
  );
  console.log(bold("\n  flight recorder (agent_traces):"));
  for (const t of res.rows) {
    const c = t.content as Record<string, string>;
    const text = c.text ?? c.answer ?? (c.tool ? `${c.tool}(${c.arg})` : c.result ?? "");
    console.log(
      `  ${dim(`it ${t.iteration} b${t.block_index}`)} ${pad(t.block_type, 12)}${text.slice(0, 90)}`,
    );
  }
}

export async function countSideEffects(db: Db, runId: string): Promise<number> {
  const res = await db.query(`select count(*)::int as n from side_effects where run_id = $1`, [runId]);
  return Number(res.rows[0]?.n ?? 0);
}
