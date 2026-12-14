import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { newDirectPool, newPool, type Db } from "../src/db.js";

let probeDb: Db;
let dbAvailable = false;

before(async () => {
  probeDb = newPool(1, "pool-probe");
  try {
    await probeDb.query("select 1");
    dbAvailable = true;
  } catch {
    dbAvailable = false;
  }
});

after(async () => {
  await probeDb.end();
});

test("newPool and newDirectPool attach error listeners and sanitize logged errors", async () => {
  const pool = newPool(1, "worker");
  const direct = newDirectPool(1, "migrate");
  const logged: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };

  try {
    assert.ok(pool.listenerCount("error") >= 1);
    assert.ok(direct.listenerCount("error") >= 1);

    pool.emit("error", new Error("Connection terminated unexpectedly postgres://u:s3cr3t@host/db"));
    direct.emit("error", new Error("idle disconnect"));

    assert.equal(logged.length, 2);
    assert.match(logged[0]!, /\[latchline-db:worker\] idle client error:/);
    assert.doesNotMatch(logged[0]!, /s3cr3t/);
    assert.match(logged[1]!, /\[latchline-db:migrate\] idle client error: idle disconnect/);
  } finally {
    console.error = origError;
    await pool.end();
    await direct.end();
  }
});

test("pg.Pool survives idle backend termination and replaces the dead connection", async (t) => {
  if (!dbAvailable) {
    t.skip("PostgreSQL not available");
    return;
  }

  const pool = newPool(2, "idle-recovery");
  const logged: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };

  try {
    const client = await pool.connect();
    const pidRes = await client.query("select pg_backend_pid() as pid");
    const terminatedPid = Number(pidRes.rows[0]?.pid);
    assert.ok(Number.isInteger(terminatedPid) && terminatedPid > 0);
    // Release client so it sits idle in the pool
    client.release();

    // Terminate the idle backend from a separate connection
    await probeDb.query("select pg_terminate_backend($1)", [terminatedPid]);

    // Wait up to 2s for pg-pool's idle error listener to log the disconnect
    const deadline = Date.now() + 2000;
    while (logged.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.ok(logged.length >= 1, "expected pool error listener to log terminated idle client");
    assert.match(logged[0]!, /\[latchline-db:idle-recovery\] idle client error:/);

    // Subsequent query must succeed on a fresh replacement backend PID
    const nextRes = await pool.query("select 1 as ok, pg_backend_pid() as pid");
    assert.equal(nextRes.rows[0]?.ok, 1);
    assert.notEqual(Number(nextRes.rows[0]?.pid), terminatedPid);
  } finally {
    console.error = origError;
    await pool.end();
  }
});
