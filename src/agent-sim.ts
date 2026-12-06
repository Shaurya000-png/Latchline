// ============================================================================
// A durable agent, simulated.
//
// The scripted tool calls stand in for LLM calls (so the repo runs with no
// API key), but the DURABILITY machinery is the real thing:
//
//   * every block the agent produces is persisted to agent_traces (the
//     flight recorder) the moment it happens, with a natural key that makes
//     re-writes idempotent;
//   * on (re)entry the agent READS ITS OWN TRACES BACK and resumes at the
//     first incomplete iteration — this is REHYDRATION. Kill the process at
//     iteration 3 of 6 and the reclaimed run continues at 3, not 0;
//   * completed tool results are recovered from the traces, so the final
//     answer is synthesized from work done across ALL incarnations of the
//     process.
//
// The save point (the step row) is coarse: "the agent ran." The flight
// recorder is fine: "here is every thought." Recovery uses the coarse grain
// to decide WHAT to retry and the fine grain to rebuild WHERE it was.
// ============================================================================
import type { Db } from "./db.js";
import type { AgentScriptStep, StepExecutionRow } from "./types.js";
import { cyan, dim } from "./paint.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface TraceRow {
  iteration: number;
  block_index: number;
  block_type: string;
  content: { text?: string; tool?: string; arg?: string; result?: string; answer?: string };
}

export async function runAgentSim(db: Db, job: StepExecutionRow): Promise<unknown> {
  const input = job.input as { goal: string; script: AgentScriptStep[] };
  const { goal, script } = input;

  const writeTrace = async (
    iteration: number,
    blockIndex: number,
    blockType: string,
    content: Record<string, unknown>,
  ): Promise<void> => {
    await db.query(
      `insert into agent_traces
         (run_id, step_id, attempt_number, iteration, block_index, block_type, content)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict on constraint uniq_agent_trace_natural_key do nothing`,
      [job.run_id, job.step_id, job.attempt_number, iteration, blockIndex, blockType, JSON.stringify(content)],
    );
  };

  // ---- REHYDRATION ---------------------------------------------------------
  // Read the flight recorder for THIS attempt. An iteration is complete iff
  // its tool_result landed. Resume at the first incomplete iteration and
  // recover the results the previous incarnation(s) already earned.
  const traceRes = await db.query(
    `select iteration, block_index, block_type, content from agent_traces
     where run_id = $1 and step_id = $2 and attempt_number = $3
     order by iteration, block_index`,
    [job.run_id, job.step_id, job.attempt_number],
  );
  const traces = traceRes.rows as TraceRow[];

  const results: string[] = [];
  for (const t of traces) {
    if (t.block_type === "tool_result" && t.content.result) results[t.iteration] = t.content.result;
  }

  // The in-flight-tool repair. A crash can land AFTER a tool executed but
  // BEFORE its tool_result was recorded — the one window where "re-run the
  // incomplete iteration" would repeat a side-effecting call. The ledger row
  // is the durable witness that the tool already ran, so we complete the
  // record instead of re-executing. (This mirrors the production harness,
  // which closes the same window with a synthetic "interrupted — verify
  // before retrying" tool result; the sim's tools are deterministic, so here
  // the record can be completed exactly. The chaos ledger assertion —
  // executions == iterations — is only a true invariant BECAUSE of this
  // repair; the first demo runs without it caught the window live.)
  const executed = await db.query(
    `select distinct iteration from agent_tool_ledger
     where run_id = $1 and step_id = $2 and attempt_number = $3`,
    [job.run_id, job.step_id, job.attempt_number],
  );
  for (const { iteration } of executed.rows as { iteration: number }[]) {
    if (results[iteration] === undefined && script[iteration]) {
      const s = script[iteration]!;
      const result = `${s.tool}(${s.arg}) -> ok`;
      await writeTrace(iteration, 1, "tool_use", { tool: s.tool, arg: s.arg });
      await writeTrace(iteration, 2, "tool_result", { result, repaired_from_ledger: true });
      results[iteration] = result;
      console.log(
        cyan(
          `[agent] iteration ${iteration}: tool had already executed before the crash — ` +
            `record completed from the ledger, NOT re-executed`,
        ),
      );
    }
  }

  const startIteration = results.filter((r) => r !== undefined).length;

  if (traces.length > 0 && startIteration > 0) {
    console.log(
      cyan(
        `[agent] REHYDRATED from flight recorder: ${startIteration}/${script.length} iterations ` +
          `already complete — resuming at iteration ${startIteration}, not 0`,
      ),
    );
    await db.query(
      `update step_executions
       set metadata = metadata || jsonb_build_object(
         'rehydrations', coalesce((metadata->>'rehydrations')::int, 0) + 1),
         updated_at = now()
       where id = $1`,
      [job.id],
    );
  }

  // ---- The loop ------------------------------------------------------------
  for (let i = startIteration; i < script.length; i++) {
    const stepScript = script[i]!;
    await writeTrace(i, 0, "thought", {
      text: `Iteration ${i}: I should call ${stepScript.tool}(${stepScript.arg})`,
    });

    // The "LLM call". This sleep is the window the chaos demo aims its
    // SIGKILLs at.
    await sleep(stepScript.thinking_ms ?? 400);

    await writeTrace(i, 1, "tool_use", { tool: stepScript.tool, arg: stepScript.arg });
    // The ACTUAL tool execution, witnessed by an append-only ledger row.
    // Unlike the traces (idempotent by natural key), the ledger has no dedup:
    // if a broken rehydration re-ran this iteration, the ledger would show it
    // even though the trace table couldn't. The chaos test counts these.
    await db.query(
      `insert into agent_tool_ledger (run_id, step_id, attempt_number, iteration)
       values ($1, $2, $3, $4)`,
      [job.run_id, job.step_id, job.attempt_number, i],
    );
    await sleep(100); // the tool itself
    const result = `${stepScript.tool}(${stepScript.arg}) -> ok`;
    await writeTrace(i, 2, "tool_result", { result });
    results[i] = result;
    console.log(dim(`[agent] iteration ${i} complete: ${result}`));
  }

  // Final answer block, one past the last scripted iteration. Idempotent like
  // every other trace write — a crash after this line but before the step's
  // terminal write replays into a clean no-op.
  const answer = `${goal} — synthesized from ${script.length} tool calls: ${results.join("; ")}`;
  await writeTrace(script.length, 0, "answer", { answer });

  const meta = await db.query(
    `select coalesce((metadata->>'rehydrations')::int, 0) as rehydrations
     from step_executions where id = $1`,
    [job.id],
  );
  const ledger = await db.query(
    `select count(*)::int as n from agent_tool_ledger
     where run_id = $1 and step_id = $2 and attempt_number = $3`,
    [job.run_id, job.step_id, job.attempt_number],
  );
  return {
    answer,
    iterations: script.length,
    rehydrations: Number(meta.rows[0]?.rehydrations ?? 0),
    // Actual tool executions across ALL incarnations of this attempt. Equal
    // to `iterations` iff no completed work was ever repeated.
    tool_executions: Number(ledger.rows[0]?.n ?? 0),
  };
}
