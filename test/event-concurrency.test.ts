import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import "../demo/tasks.js";
import { runMigrations } from "../db/migrate.js";
import { resetDatabase } from "../db/reset.js";
import { newPool, type Db } from "../src/db.js";
import { startRun } from "../src/engine.js";
import { getRunDetail, getRunEvents, getRunStreamCursor } from "../src/queries.js";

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

test("PostgreSQL concurrent commit inversion: id > cursor misses delayed tx, while production getRunStreamCursor + getRunDetail recovers it", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  // Use two independent approval steps with async: false so startRun settles
  // completely before we open our controlled concurrent transactions.
  const runId = await startRun(db, "concurrent-event-audit", {
    steps: [
      { id: "step-a", type: "approval" },
      { id: "step-b", type: "approval" },
    ],
  });

  const initialEvents = await getRunEvents(db, runId);
  assert.equal(initialEvents.length, 4, "expected 4 settled initial events (running + awaiting_approval x2)");
  const initialMaxId = initialEvents[initialEvents.length - 1]!.id;

  const clientA = await db.connect();
  const clientB = await db.connect();

  try {
    // Transaction A updates step-a (allocating lower identity idA) and holds open.
    await clientA.query("begin");
    await clientA.query(
      `update step_executions
          set status = 'succeeded', updated_at = now()
        where run_id = $1 and step_id = 'step-a'`,
      [runId],
    );

    // Transaction B updates step-b (allocating higher identity idB) and commits first.
    await clientB.query("begin");
    await clientB.query(
      `update step_executions
          set status = 'succeeded', updated_at = now()
        where run_id = $1 and step_id = 'step-b'`,
      [runId],
    );
    await clientB.query("commit");

    // 1. Production SSE cursor + full snapshot sees step-b's event (idB), not step-a's yet.
    const sseCursorBefore = await getRunStreamCursor(db, runId);
    assert.ok(sseCursorBefore);
    assert.equal(sseCursorBefore.eventCount, 5);

    const detailBefore = await getRunDetail(db, runId);
    assert.ok(detailBefore);
    const stepBSucceeded = detailBefore.events.find(
      (e) => e.step_id === "step-b" && e.event_type === "succeeded",
    );
    assert.ok(stepBSucceeded, "step-b succeeded event should be visible after txB commit");
    assert.ok(
      !detailBefore.events.some((e) => e.step_id === "step-a" && e.event_type === "succeeded"),
      "step-a succeeded event must not be visible before txA commit",
    );

    // Suppose a consumer used incremental `id > cursor` and advanced cursor to idB:
    const incrementalCursor = stepBSucceeded.id;
    assert.ok(BigInt(incrementalCursor) > BigInt(initialMaxId));

    // Now Transaction A commits its earlier-allocated event (idA < idB).
    await clientA.query("commit");

    // 2. Prove `getRunEvents(db, runId, incrementalCursor)` permanently skips idA:
    const missedByAfterId = await getRunEvents(db, runId, incrementalCursor);
    assert.equal(
      missedByAfterId.some((e) => e.step_id === "step-a" && e.event_type === "succeeded"),
      false,
      "incremental id > cursor query permanently skips earlier-allocated committed event",
    );

    // 3. Prove production SSE cursor (`count(*)`) + `getRunDetail` recovers idA without loss:
    const sseCursorAfter = await getRunStreamCursor(db, runId);
    assert.ok(sseCursorAfter);
    assert.equal(
      sseCursorAfter.eventCount,
      sseCursorBefore.eventCount + 1,
      "SSE cursor eventCount must detect newly committed lower-ID event",
    );

    const detailAfter = await getRunDetail(db, runId);
    assert.ok(detailAfter);
    const stepASucceeded = detailAfter.events.find(
      (e) => e.step_id === "step-a" && e.event_type === "succeeded",
    );
    assert.ok(stepASucceeded, "full snapshot must include step-a succeeded event after txA commit");
    assert.ok(
      BigInt(stepASucceeded.id) < BigInt(stepBSucceeded.id),
      "confirms commit inversion: step-a id < step-b id despite committing later",
    );
    assert.equal(detailAfter.events.length, 6);
  } finally {
    await clientA.query("rollback").catch(() => {});
    await clientB.query("rollback").catch(() => {});
    clientA.release();
    clientB.release();
  }
});
