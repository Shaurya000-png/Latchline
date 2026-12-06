import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import "../demo/tasks.js";
import { resetDatabase } from "../db/reset.js";
import { newPool, type Db } from "../src/db.js";
import { createApiServer } from "../src/api/server.js";
import { issueSessionToken, verifySessionToken } from "../src/api/session.js";

const TEST_SECRET = "test-session-secret-for-unit-and-api-tests";

function fakeDb(): Db {
  return {
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as Db;
}

async function withServer(
  db: Db,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createApiServer(db, { sessionSecret: TEST_SECRET });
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

// ---------------------------------------------------------------------------
// Pure session & auth middleware tests (no DB required)
// ---------------------------------------------------------------------------

test("api: GET /api/tasks is public and returns registered tasks and presets", async () => {
  await withServer(fakeDb(), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/tasks`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { tasks: string[]; presets: { id: string }[] };
    assert.ok(body.tasks.includes("make_items"));
    assert.ok(body.tasks.includes("process_item"));
    assert.ok(body.presets.some((p) => p.id === "fanout-pipeline"));
  });
});

test("session: anonymous visitor can obtain a valid signed session token", async () => {
  await withServer(fakeDb(), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/session`, { method: "POST" });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { token: string; sessionId: string; expiresAt: number };
    assert.ok(body.token.includes("."));
    assert.ok(body.sessionId.length > 0);
    const claims = verifySessionToken(body.token, TEST_SECRET);
    assert.equal(claims?.sessionId, body.sessionId);
  });
});

test("session: missing, malformed, expired, and tampered tokens receive 401", async () => {
  await withServer(fakeDb(), async (baseUrl) => {
    // 1. Missing token
    const missing = await fetch(`${baseUrl}/api/runs`);
    assert.equal(missing.status, 401);

    // 2. Malformed token
    const malformed = await fetch(`${baseUrl}/api/runs`, {
      headers: { Authorization: "Bearer not.a.valid.jwt" },
    });
    assert.equal(malformed.status, 401);

    // 3. Expired token (ttl = -10s)
    const expired = issueSessionToken(TEST_SECRET, -10);
    const expiredRes = await fetch(`${baseUrl}/api/runs`, {
      headers: { Authorization: `Bearer ${expired.token}` },
    });
    assert.equal(expiredRes.status, 401);

    // 4. Tampered token
    const valid = issueSessionToken(TEST_SECRET);
    const [payload, sig] = valid.token.split(".");
    const tamperedSig = (sig!.startsWith("a") ? "b" : "a") + sig!.slice(1);
    const tamperedRes = await fetch(`${baseUrl}/api/runs`, {
      headers: { Authorization: `Bearer ${payload}.${tamperedSig}` },
    });
    assert.equal(tamperedRes.status, 401);
  });
});

test("api: POST /api/runs rejects empty name or cyclic DAG when authenticated", async () => {
  await withServer(fakeDb(), async (baseUrl) => {
    const { token } = issueSessionToken(TEST_SECRET);
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };

    const res1 = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "", plan: { steps: [{ id: "a", type: "task" }] } }),
    });
    assert.equal(res1.status, 400);

    const res2 = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "bad-cycle",
        plan: {
          steps: [
            { id: "a", type: "task", depends_on: ["b"] },
            { id: "b", type: "task", depends_on: ["a"] },
          ],
        },
      }),
    });
    assert.equal(res2.status, 400);
    const body2 = (await res2.json()) as { error: string };
    assert.match(body2.error, /cycle/);
  });
});

test("api: GET /api/runs/:id rejects invalid UUID when authenticated", async () => {
  await withServer(fakeDb(), async (baseUrl) => {
    const { token } = issueSessionToken(TEST_SECRET);
    const res = await fetch(`${baseUrl}/api/runs/not-a-uuid`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 400);
  });
});

// ---------------------------------------------------------------------------
// Real-Postgres ownership isolation tests
// ---------------------------------------------------------------------------

let realDb: Db;
let dbAvailable = false;

before(async () => {
  realDb = newPool();
  try {
    await realDb.query("select 1");
    await resetDatabase();
    dbAvailable = true;
  } catch {
    // skipped below if DB unavailable
  }
});

after(async () => {
  await realDb?.end();
});

test("ownership: session A can create/read its runs; session B cannot read, approve, retry, cancel, or stream them", async (t) => {
  if (!dbAvailable) return t.skip();

  await withServer(realDb, async (baseUrl) => {
    const sessA = (await (await fetch(`${baseUrl}/api/session`, { method: "POST" })).json()) as {
      token: string;
      sessionId: string;
    };
    const sessB = (await (await fetch(`${baseUrl}/api/session`, { method: "POST" })).json()) as {
      token: string;
      sessionId: string;
    };

    const headersA = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sessA.token}`,
    };
    const headersB = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sessB.token}`,
    };

    // Session A creates an approval workflow (even if caller passes a fake owner_id, server ignores it)
    const createRes = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        name: "owner-a-approval",
        owner_id: sessB.sessionId,
        plan: {
          steps: [
            { id: "gate", type: "approval" },
            { id: "publish", type: "task", task: "finish", depends_on: ["gate"] },
          ],
        },
      }),
    });
    assert.equal(createRes.status, 201);
    const { id: runAId } = (await createRes.json()) as { id: string };

    // Wait briefly for async advance() to park at awaiting_approval
    await new Promise((r) => setTimeout(r, 150));

    // Session A can list and read its own workflow
    const listA = (await (await fetch(`${baseUrl}/api/runs`, { headers: headersA })).json()) as {
      runs: { id: string; owner_id: string }[];
    };
    assert.ok(listA.runs.some((r) => r.id === runAId && r.owner_id === sessA.sessionId));

    const detailA = await fetch(`${baseUrl}/api/runs/${runAId}`, { headers: headersA });
    assert.equal(detailA.status, 200);

    // Session B does not see Session A's workflow in list or detail (404)
    const listB = (await (await fetch(`${baseUrl}/api/runs`, { headers: headersB })).json()) as {
      runs: { id: string }[];
    };
    assert.equal(listB.runs.some((r) => r.id === runAId), false);

    const detailB = await fetch(`${baseUrl}/api/runs/${runAId}`, { headers: headersB });
    assert.equal(detailB.status, 404);

    // Session B cannot approve, retry, cancel, or subscribe to SSE stream of Session A's run
    const approveB = await fetch(`${baseUrl}/api/runs/${runAId}/steps/gate/approve`, {
      method: "POST",
      headers: headersB,
      body: JSON.stringify({ approved: true }),
    });
    assert.equal(approveB.status, 404);

    const retryB = await fetch(`${baseUrl}/api/runs/${runAId}/retry`, {
      method: "POST",
      headers: headersB,
      body: JSON.stringify({ fromStepId: "gate" }),
    });
    assert.equal(retryB.status, 404);

    const cancelB = await fetch(`${baseUrl}/api/runs/${runAId}/cancel`, {
      method: "POST",
      headers: headersB,
    });
    assert.equal(cancelB.status, 404);

    const streamB = await fetch(`${baseUrl}/api/runs/${runAId}/stream`, { headers: headersB });
    assert.equal(streamB.status, 404);

    // Session A can still approve and complete its own workflow
    const approveA = await fetch(`${baseUrl}/api/runs/${runAId}/steps/gate/approve`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ approved: true }),
    });
    assert.equal(approveA.status, 200);
    const completedA = (await (
      await fetch(`${baseUrl}/api/runs/${runAId}`, { headers: headersA })
    ).json()) as { run: { status: string } };
    assert.equal(completedA.run.status, "completed");
  });
});
