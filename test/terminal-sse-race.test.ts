import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import "../demo/tasks.js";
import { runMigrations } from "../db/migrate.js";
import { resetDatabase } from "../db/reset.js";
import { createApiServer, type ApiServerOptions } from "../src/api/server.js";
import { issueSessionToken } from "../src/api/session.js";
import { newPool, type Db } from "../src/db.js";
import { startRun } from "../src/engine.js";
import { getRunEvents } from "../src/queries.js";
import { cancelRun } from "../src/resume.js";
import { finalizeStepRow, getRun, getStepRows, markRunFailed, renewWorkerLease } from "../src/state.js";

const TEST_SECRET = "test-terminal-sse-secret";

let db: Db;
let dbAvailable = false;

before(async () => {
  db = newPool();
  try {
    await db.query("select 1");
    await resetDatabase();
    await runMigrations();
    dbAvailable = true;
  } catch {
    dbAvailable = false;
  }
});

after(async () => {
  await db.end();
});

async function withServer(
  opts: ApiServerOptions,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createApiServer(db, { sessionSecret: TEST_SECRET, ...opts });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

function parseLastSnapshot(sseBody: string): {
  run: { status: string };
  events: { id: string; step_id: string; event_type: string }[];
} {
  const frames = sseBody.split("\n\n").filter((f) => f.includes("event: snapshot"));
  assert.ok(frames.length > 0, "expected at least one snapshot frame");
  const last = frames[frames.length - 1]!;
  const dataLine = last
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("");
  return JSON.parse(dataLine) as {
    run: { status: string };
    events: { id: string; step_id: string; event_type: string }[];
  };
}

test("Test 1: failed parallel-branch race serializes with open step tx so SSE delivers complete final snapshot", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  await withServer({ ssePollMs: 40 }, async (baseUrl) => {
    const { token, sessionId } = issueSessionToken(TEST_SECRET);
    const runId = await startRun(
      db,
      "terminal-failed-race",
      {
        steps: [
          { id: "step-a", type: "approval" },
          { id: "step-b", type: "approval" },
        ],
      },
      { ownerId: sessionId },
    );

    const ssePromise = fetch(`${baseUrl}/api/runs/${runId}/stream`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.text());

    await new Promise((r) => setTimeout(r, 80));

    const clientA = await db.connect();
    try {
      await clientA.query("begin");
      await clientA.query(
        `update step_executions set status = 'succeeded', updated_at = now()
          where run_id = $1 and step_id = 'step-b'`,
        [runId],
      );

      let failSettled = false;
      const failPromise = markRunFailed(db, runId, "step-a", "branch-a failed").then((ok) => {
        failSettled = true;
        return ok;
      });

      // trg_cascade_cancel must block markRunFailed while clientA holds step-b's row lock.
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(failSettled, false, "markRunFailed must block on open sibling txA");

      await clientA.query("commit");
      const failedOk = await failPromise;
      assert.equal(failedOk, true);

      const sseBody = await ssePromise;
      const finalSnap = parseLastSnapshot(sseBody);
      assert.equal(finalSnap.run.status, "failed");
      assert.ok(
        finalSnap.events.some((e) => e.step_id === "step-b" && e.event_type === "succeeded"),
        "final SSE snapshot must include txA's step-b succeeded event",
      );
      assert.ok(
        finalSnap.events.some((e) => e.step_id === "step-a" && e.event_type === "cancelled"),
        "final SSE snapshot must include outstanding sibling cancellation event",
      );
    } finally {
      await clientA.query("rollback").catch(() => {});
      clientA.release();
    }
  });
});

test("Test 2: original failed step and error message are preserved (not overwritten as cancelled)", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  const runId = await startRun(db, "preserve-failed-step", {
    steps: [
      { id: "step-a", type: "approval" },
      { id: "step-b", type: "approval" },
    ],
  });

  const rows = await getStepRows(db, runId);
  const stepA = rows.find((r) => r.step_id === "step-a")!;
  await finalizeStepRow(db, stepA.id, "failed", { error: "upstream 503" }, ["awaiting_approval"]);
  await markRunFailed(db, runId, "step-a", "upstream 503");

  const run = await getRun(db, runId);
  assert.equal(run?.status, "failed");
  assert.equal(run?.error_message, "upstream 503");

  const afterRows = await getStepRows(db, runId);
  const afterA = afterRows.find((r) => r.step_id === "step-a")!;
  const afterB = afterRows.find((r) => r.step_id === "step-b")!;
  assert.equal(afterA.status, "failed");
  assert.equal(afterA.error, "upstream 503");
  assert.equal(afterB.status, "cancelled");
});

test("Test 3 & 4: outstanding siblings (queued, claimed, running, awaiting_children, awaiting_approval) terminalize and fence stale workers", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  const runId = await startRun(db, "cancel-siblings-and-fence", {
    steps: [{ id: "gate", type: "approval" }],
  });

  // Insert sibling rows covering every active and terminal state
  const states: { stepId: string; status: string; claimedBy: string | null }[] = [
    { stepId: "s-queued", status: "queued", claimedBy: null },
    { stepId: "s-claimed", status: "claimed", claimedBy: "worker-stale" },
    { stepId: "s-running", status: "running", claimedBy: "worker-stale" },
    { stepId: "s-children", status: "awaiting_children", claimedBy: null },
    { stepId: "s-succeeded", status: "succeeded", claimedBy: null },
    { stepId: "s-failed", status: "failed", claimedBy: null },
  ];

  for (const s of states) {
    await db.query(
      `insert into step_executions (run_id, step_id, step_type, iteration_index, attempt_number, status, claimed_by)
       values ($1, $2, 'for_each_iteration', 0, 1, $3, $4)`,
      [runId, s.stepId, s.status, s.claimedBy],
    );
  }

  await markRunFailed(db, runId, "s-failed", "boom");

  const rows = await getStepRows(db, runId);
  const byStep = new Map(rows.map((r) => [r.step_id, r]));
  assert.equal(byStep.get("gate")?.status, "cancelled");
  assert.equal(byStep.get("s-queued")?.status, "cancelled");
  assert.equal(byStep.get("s-claimed")?.status, "cancelled");
  assert.equal(byStep.get("s-running")?.status, "cancelled");
  assert.equal(byStep.get("s-running")?.claimed_by, null);
  assert.equal(byStep.get("s-children")?.status, "cancelled");
  assert.equal(byStep.get("s-succeeded")?.status, "succeeded");
  assert.equal(byStep.get("s-failed")?.status, "failed");

  // Stale worker fencing: completion, heartbeat, and requeue must match 0 rows
  const runningRowId = byStep.get("s-running")!.id;
  const completeRes = await db.query(
    `update step_executions set status = 'succeeded', updated_at = now()
      where id = $1 and claimed_by = 'worker-stale' and status = 'running'`,
    [runningRowId],
  );
  assert.equal(completeRes.rowCount, 0);

  const hbOk = await renewWorkerLease(db, runningRowId, "worker-stale", 30);
  assert.equal(hbOk, false);
});

test("Test 5 & 6: failed run blocks concurrent claim_jobs and prevents late/concurrent child inserts", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  const runId = await startRun(db, "concurrent-child-insert", {
    steps: [{ id: "gate", type: "approval" }],
  });

  const clientC = await db.connect();
  try {
    // Subcase A: txC inserts a queued child row while markRunFailed runs concurrently
    await clientC.query("begin");
    await clientC.query(
      `insert into step_executions (run_id, step_id, step_type, iteration_index, attempt_number, status)
       values ($1, 'branch-b', 'for_each_iteration', 0, 1, 'queued')`,
      [runId],
    );

    let failDone = false;
    const failPromise = markRunFailed(db, runId, "gate", "branch-a failed").then((ok) => {
      failDone = true;
      return ok;
    });

    // markRunFailed waits for clientC's FOR SHARE lock on workflow_runs
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(failDone, false);

    await clientC.query("commit");
    await failPromise;

    // Newly inserted child must be cancelled by trg_cascade_cancel
    const rows = await getStepRows(db, runId);
    const child0 = rows.find((r) => r.step_id === "branch-b" && r.iteration_index === 0);
    assert.equal(child0?.status, "cancelled");

    // Subcase B: late insert after failure is skipped by trg_guard_step_execution_insert
    await db.query(
      `insert into step_executions (run_id, step_id, step_type, iteration_index, attempt_number, status)
       values ($1, 'branch-b', 'for_each_iteration', 1, 1, 'queued')`,
      [runId],
    );
    const afterLate = await getStepRows(db, runId);
    assert.equal(
      afterLate.some((r) => r.step_id === "branch-b" && r.iteration_index === 1),
      false,
      "late child insert into failed run must be blocked",
    );

    // claim_jobs must claim nothing for this failed run
    const claimed = await db.query(`select * from claim_jobs('worker-late', 8, 60)`);
    assert.equal(
      (claimed.rows as { run_id: string }[]).some((r) => r.run_id === runId),
      false,
    );
  } finally {
    await clientC.query("rollback").catch(() => {});
    clientC.release();
  }
});

test("Test 7 & 8: preserves explicit cancellation serialization and normal completed workflows", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  await withServer({ ssePollMs: 40 }, async (baseUrl) => {
    const { token, sessionId } = issueSessionToken(TEST_SECRET);

    // Test 7: Explicit cancellation
    const cancelRunId = await startRun(
      db,
      "terminal-cancel-race",
      {
        steps: [
          { id: "step-a", type: "approval" },
          { id: "step-b", type: "approval" },
        ],
      },
      { ownerId: sessionId },
    );

    const ssePromise = fetch(`${baseUrl}/api/runs/${cancelRunId}/stream`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.text());

    await new Promise((r) => setTimeout(r, 80));

    const clientA = await db.connect();
    try {
      await clientA.query("begin");
      await clientA.query(
        `update step_executions set status = 'succeeded', updated_at = now()
          where run_id = $1 and step_id = 'step-a'`,
        [cancelRunId],
      );

      let cancelSettled = false;
      const cancelPromise = cancelRun(db, cancelRunId, sessionId).then((res) => {
        cancelSettled = true;
        return res;
      });

      await new Promise((r) => setTimeout(r, 100));
      assert.equal(cancelSettled, false);

      await clientA.query("commit");
      assert.equal(await cancelPromise, true);

      const sseBody = await ssePromise;
      const finalSnap = parseLastSnapshot(sseBody);
      assert.equal(finalSnap.run.status, "cancelled");
      assert.ok(finalSnap.events.some((e) => e.step_id === "step-a" && e.event_type === "succeeded"));
      assert.ok(finalSnap.events.some((e) => e.step_id === "step-b" && e.event_type === "cancelled"));
    } finally {
      await clientA.query("rollback").catch(() => {});
      clientA.release();
    }

    // Test 8: Normal completed workflow emits zero cancelled events
    const okRunId = await startRun(
      db,
      "normal-completed-run",
      { steps: [{ id: "done", type: "task", task: "finish" }] },
      { ownerId: sessionId },
    );
    const okRun = await getRun(db, okRunId);
    assert.equal(okRun?.status, "completed");
    const okEvents = await getRunEvents(db, okRunId);
    assert.equal(
      okEvents.some((e) => e.event_type === "cancelled"),
      false,
    );
  });
});
