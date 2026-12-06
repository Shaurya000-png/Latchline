import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import "../demo/tasks.js";
import { resetDatabase } from "../db/reset.js";
import { getDatabaseUrl, newPool, type Db } from "../src/db.js";
import { startRun } from "../src/engine.js";
import { cancelRun } from "../src/resume.js";
import { createApiServer, parseCorsOrigins, redactSecrets, type ApiServerOptions } from "../src/api/server.js";
import { getSessionSecret, issueSessionToken } from "../src/api/session.js";
import { WORKFLOW_PRESETS } from "../src/api/templates.js";
import { validateWorkflowPlan } from "../src/api/validate-plan.js";

const TEST_SECRET = "test-security-secret";

function fakeDb(): Db {
  return {
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as Db;
}

async function withServer(
  db: Db,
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

// ---------------------------------------------------------------------------
// 1. Workflow Plan Validation
// ---------------------------------------------------------------------------

test("validation: all built-in demo presets pass strict plan validation", () => {
  for (const preset of WORKFLOW_PRESETS) {
    const res = validateWorkflowPlan(preset.name, preset.plan);
    assert.equal(res.name, preset.name);
  }
});

test("validation: rejects unknown step type, unknown task, and >25 steps", () => {
  assert.throws(
    () => validateWorkflowPlan("bad-type", { steps: [{ id: "a", type: "shell_exec" }] }),
    /invalid step type/,
  );
  assert.throws(
    () => validateWorkflowPlan("bad-task", { steps: [{ id: "a", type: "task", task: "rm_rf" }] }),
    /unknown task/,
  );
  const tooMany = Array.from({ length: 26 }, (_, i) => ({
    id: `s${i}`,
    type: "task" as const,
    task: "finish",
  }));
  assert.throws(() => validateWorkflowPlan("too-many", { steps: tooMany }), /exceeds maximum of 25/);
});

test("validation: rejects excessive generated items, fan-out, agent script, thinking_ms, and cumulative fan-out", () => {
  assert.throws(
    () =>
      validateWorkflowPlan("huge-items", {
        steps: [{ id: "p", type: "task", task: "make_items", input: { count: 101 } }],
      }),
    /make_items count/,
  );

  assert.throws(
    () =>
      validateWorkflowPlan("huge-agent-script", {
        steps: [
          {
            id: "a",
            type: "agent",
            goal: "research",
            script: Array.from({ length: 21 }, () => ({ tool: "list_documents", arg: "x" })),
          },
        ],
      }),
    /exceeds maximum of 20/,
  );

  assert.throws(
    () =>
      validateWorkflowPlan("huge-thinking", {
        steps: [
          {
            id: "a",
            type: "agent",
            goal: "research",
            script: [{ tool: "list_documents", arg: "x", thinking_ms: 5001 }],
          },
        ],
      }),
    /thinking_ms/,
  );

  assert.throws(
    () =>
      validateWorkflowPlan("bad-tool", {
        steps: [
          {
            id: "a",
            type: "agent",
            goal: "research",
            script: [{ tool: "exec_bash", arg: "whoami" }],
          },
        ],
      }),
    /disallowed tool/,
  );

  // Cumulative fan-out: 3 make_items(90) -> 3 for_each = 270 queued tasks (> 250)
  assert.throws(
    () =>
      validateWorkflowPlan("cumulative", {
        steps: [
          { id: "p1", type: "task", task: "make_items", input: { count: 90 } },
          { id: "f1", type: "for_each", depends_on: ["p1"], items: "{{steps.p1.output.items}}", item_task: "process_item" },
          { id: "p2", type: "task", task: "make_items", input: { count: 90 } },
          { id: "f2", type: "for_each", depends_on: ["p2"], items: "{{steps.p2.output.items}}", item_task: "process_item" },
          { id: "p3", type: "task", task: "make_items", input: { count: 90 } },
          { id: "f3", type: "for_each", depends_on: ["p3"], items: "{{steps.p3.output.items}}", item_task: "process_item" },
        ],
      }),
    /cumulative queued tasks/,
  );
});

// ---------------------------------------------------------------------------
// 2. Rate Limiting
// ---------------------------------------------------------------------------

test("rate-limit: enforces 429 + Retry-After on session, runs, mutations, and SSE", async () => {
  const tightLimits = {
    sessionPerIp: { maxRequests: 2, windowMs: 60_000 },
    createRunPerSession: { maxRequests: 1, windowMs: 60_000 },
    createRunPerIp: { maxRequests: 10, windowMs: 60_000 },
    mutationPerSession: { maxRequests: 1, windowMs: 60_000 },
    mutationPerIp: { maxRequests: 10, windowMs: 60_000 },
    ssePerSession: { maxRequests: 1, windowMs: 60_000 },
    ssePerIp: { maxRequests: 10, windowMs: 60_000 },
  };

  await withServer(fakeDb(), { rateLimits: tightLimits }, async (baseUrl) => {
    // Session limit (max 2)
    assert.equal((await fetch(`${baseUrl}/api/session`, { method: "POST" })).status, 201);
    assert.equal((await fetch(`${baseUrl}/api/session`, { method: "POST" })).status, 201);
    const s3 = await fetch(`${baseUrl}/api/session`, { method: "POST" });
    assert.equal(s3.status, 429);
    assert.ok(Number(s3.headers.get("retry-after")) >= 1);

    const { token } = issueSessionToken(TEST_SECRET);
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    // Create run limit (max 1) -> first hits 400 (validation), second hits 429
    const r1 = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "", plan: { steps: [] } }),
    });
    assert.equal(r1.status, 400);
    const r2 = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "", plan: { steps: [] } }),
    });
    assert.equal(r2.status, 429);
    assert.ok(Number(r2.headers.get("retry-after")) >= 1);

    // Mutation limit (max 1)
    const id = "00000000-0000-0000-0000-000000000001";
    const m1 = await fetch(`${baseUrl}/api/runs/${id}/cancel`, { method: "POST", headers });
    assert.equal(m1.status, 404);
    const m2 = await fetch(`${baseUrl}/api/runs/${id}/cancel`, { method: "POST", headers });
    assert.equal(m2.status, 429);
    assert.ok(Number(m2.headers.get("retry-after")) >= 1);

    // SSE limit (max 1)
    const sse1 = await fetch(`${baseUrl}/api/runs/${id}/stream`, { headers });
    assert.equal(sse1.status, 404);
    const sse2 = await fetch(`${baseUrl}/api/runs/${id}/stream`, { headers });
    assert.equal(sse2.status, 429);
  });
});

// ---------------------------------------------------------------------------
// 3. CORS & Security Headers
// ---------------------------------------------------------------------------

test("cors & headers: allowlist, preflight, non-reflection, and security headers", async () => {
  await withServer(
    fakeDb(),
    { allowedOrigins: ["https://latchline.example"] },
    async (baseUrl) => {
      // Allowed origin
      const okRes = await fetch(`${baseUrl}/api/tasks`, {
        headers: { Origin: "https://latchline.example" },
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get("access-control-allow-origin"), "https://latchline.example");
      assert.equal(okRes.headers.get("vary"), "Origin");
      assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(okRes.headers.get("x-frame-options"), "DENY");
      assert.equal(okRes.headers.get("referrer-policy"), "no-referrer");
      assert.equal(okRes.headers.get("cache-control"), "no-store");

      // Unapproved origin must NOT be reflected
      const badRes = await fetch(`${baseUrl}/api/tasks`, {
        headers: { Origin: "https://attacker.example" },
      });
      assert.equal(badRes.status, 200);
      assert.equal(badRes.headers.get("access-control-allow-origin"), null);

      // OPTIONS preflight
      const preflight = await fetch(`${baseUrl}/api/runs`, {
        method: "OPTIONS",
        headers: { Origin: "https://latchline.example" },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "https://latchline.example");
      assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /Authorization/);
    },
  );
});

// ---------------------------------------------------------------------------
// 4. Input Handling & Error Safety
// ---------------------------------------------------------------------------

test("input & errors: invalid limit/offset, malformed stepId, and DB error redaction", async () => {
  const brokenDb = {
    query: async () => {
      throw new Error("password authentication failed for postgres://user:supersecret@db.internal:5432/prod");
    },
  } as unknown as Db;

  await withServer(brokenDb, {}, async (baseUrl) => {
    const { token } = issueSessionToken(TEST_SECRET);
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    const badLimit = await fetch(`${baseUrl}/api/runs?limit=abc`, { headers });
    assert.equal(badLimit.status, 400);

    const badOffset = await fetch(`${baseUrl}/api/runs?offset=-5`, { headers });
    assert.equal(badOffset.status, 400);

    const badStepId = await fetch(
      `${baseUrl}/api/runs/00000000-0000-0000-0000-000000000001/steps/%E0%A4%A/approve`,
      { method: "POST", headers, body: JSON.stringify({ approved: true }) },
    );
    assert.equal(badStepId.status, 400);

    // Internal DB error must not leak connection string or SQL details
    const dbErrRes = await fetch(`${baseUrl}/api/runs`, { headers });
    assert.equal(dbErrRes.status, 500);
    const body = (await dbErrRes.json()) as { error: string };
    assert.equal(body.error, "internal server error");

    const redacted = redactSecrets("failed postgres://admin:p4ssw0rd@host:5432/db Bearer abc.def");
    assert.ok(!redacted.includes("p4ssw0rd"));
    assert.ok(!redacted.includes("abc.def"));
  });
});

// ---------------------------------------------------------------------------
// 5. Production Environment Safeguards
// ---------------------------------------------------------------------------

test("production config: fails fast on missing DATABASE_URL, SESSION_SECRET, or missing/wildcard CORS_ORIGIN", () => {
  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
    SESSION_SECRET: process.env.SESSION_SECRET,
    CORS_ORIGIN: process.env.CORS_ORIGIN,
  };

  try {
    process.env.NODE_ENV = "production";
    delete process.env.DATABASE_URL;
    delete process.env.SESSION_SECRET;
    delete process.env.CORS_ORIGIN;

    assert.throws(() => getDatabaseUrl(), /DATABASE_URL/);
    assert.throws(() => getSessionSecret(), /SESSION_SECRET/);
    assert.throws(() => parseCorsOrigins(), /CORS_ORIGIN/);
    assert.throws(() => parseCorsOrigins("*"), /wildcard/);
  } finally {
    process.env.NODE_ENV = prevEnv.NODE_ENV;
    if (prevEnv.DATABASE_URL !== undefined) process.env.DATABASE_URL = prevEnv.DATABASE_URL;
    else delete process.env.DATABASE_URL;
    if (prevEnv.SESSION_SECRET !== undefined) process.env.SESSION_SECRET = prevEnv.SESSION_SECRET;
    else delete process.env.SESSION_SECRET;
    if (prevEnv.CORS_ORIGIN !== undefined) process.env.CORS_ORIGIN = prevEnv.CORS_ORIGIN;
    else delete process.env.CORS_ORIGIN;
  }
});

// ---------------------------------------------------------------------------
// 6. Real-Postgres SSE Lifecycle & Approval/Cancel Race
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

test("sse: terminal run sends final snapshot and closes; concurrent stream limit enforced", async (t) => {
  if (!dbAvailable) return t.skip();

  await withServer(realDb, { maxSsePerSession: 1, ssePollMs: 100 }, async (baseUrl) => {
    const { token, sessionId } = issueSessionToken(TEST_SECRET);
    const headers = { Authorization: `Bearer ${token}` };

    // 1. Terminal run closes immediately after initial snapshot
    const completedRunId = await startRun(
      realDb,
      "sse-terminal",
      { steps: [{ id: "done", type: "task", task: "finish" }] },
      { ownerId: sessionId },
    );

    const termRes = await fetch(`${baseUrl}/api/runs/${completedRunId}/stream`, { headers });
    assert.equal(termRes.status, 200);
    assert.equal(termRes.headers.get("cache-control"), "no-cache, no-transform");
    const termBody = await termRes.text();
    assert.match(termBody, /event: snapshot/);
    assert.match(termBody, /"status":"completed"/);

    // 2. Active run holds stream open until cancelled; second stream hits 429; cancel closes first stream
    const activeRunId = await startRun(
      realDb,
      "sse-active",
      { steps: [{ id: "gate", type: "approval" }] },
      { ownerId: sessionId },
    );

    const ac = new AbortController();
    const activeRes = await fetch(`${baseUrl}/api/runs/${activeRunId}/stream`, {
      headers,
      signal: ac.signal,
    });
    assert.equal(activeRes.status, 200);

    // Second concurrent stream for same session hits 429
    const overLimit = await fetch(`${baseUrl}/api/runs/${activeRunId}/stream`, { headers });
    assert.equal(overLimit.status, 429);
    assert.ok(Number(overLimit.headers.get("retry-after")) >= 1);

    // Cancel the active run and verify stream receives final snapshot and closes
    await cancelRun(realDb, activeRunId, sessionId);
    const fullStreamText = await activeRes.text();
    assert.match(fullStreamText, /"status":"cancelled"/);
  });
});

test("race: approval after cancellation returns 409 Conflict", async (t) => {
  if (!dbAvailable) return t.skip();

  await withServer(realDb, {}, async (baseUrl) => {
    const { token, sessionId } = issueSessionToken(TEST_SECRET);
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    const runId = await startRun(
      realDb,
      "approve-cancel-race",
      { steps: [{ id: "gate", type: "approval" }] },
      { ownerId: sessionId },
    );

    await cancelRun(realDb, runId, sessionId);

    const approveRes = await fetch(`${baseUrl}/api/runs/${runId}/steps/gate/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approved: true }),
    });
    assert.equal(approveRes.status, 409);
  });
});
