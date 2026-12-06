// ============================================================================
// The STRUCTURAL gate — a test that enforces architecture, not behavior.
//
// Invariant: every workflow_runs write goes through exactly one module.
//   * UPDATEs: only src/state.ts (updateRunState / markRunFailed)
//   * INSERTs: only src/engine.ts (startRun)
//
// Why a test and not a code-review rule: review scales with reviewer
// attention; this scales with `git push`. In the production system this
// pattern guards the run-state chokepoint, the auth guard, and the
// current-attempt read — and it has caught real bypasses that review missed.
// The gate also asserts the allowed sites DO match, so a refactor that
// renames the table can't silently turn the gate into a no-op.
// ============================================================================
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Walk the ENTIRE repo (code + SQL), not a curated subset — a gate that only
// watches the directories that existed when it was written stops gating the
// day someone adds a new one. Only dependency/VCS dirs are excluded.
const SKIP_DIRS = new Set(["node_modules", ".git", ".github"]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...walk(join(dir, entry.name)));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".sql")) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const sources = walk(root)
  .map((f) => ({
    path: relative(root, f).replace(/\\/g, "/"),
    text: readFileSync(f, "utf8"),
  }))
  // The gate file itself discusses the forbidden patterns (in regexes and
  // comments) and is the one file that may name them without performing them.
  .filter((s) => s.path !== "test/chokepoint.test.ts");

test("chokepoint: only src/state.ts updates workflow_runs", () => {
  // Optional schema qualifier included so `update public.workflow_runs`
  // cannot slip past the gate.
  const pattern = /update\s+(\w+\.)?workflow_runs/i;
  const offenders = sources.filter((s) => pattern.test(s.text) && s.path !== "src/state.ts");
  assert.deepEqual(
    offenders.map((o) => o.path),
    [],
    `workflow_runs UPDATEs outside the chokepoint: ${offenders.map((o) => o.path).join(", ")}. ` +
      `Route through updateRunState/markRunFailed in src/state.ts.`,
  );
  // Self-check: the gate must actually match the chokepoint, or it gates nothing.
  const chokepoint = sources.find((s) => s.path === "src/state.ts");
  assert.ok(chokepoint && pattern.test(chokepoint.text), "gate self-check failed: chokepoint not found");
});

test("chokepoint: only src/engine.ts inserts workflow_runs", () => {
  const pattern = /insert\s+into\s+(\w+\.)?workflow_runs/i;
  const offenders = sources.filter((s) => pattern.test(s.text) && s.path !== "src/engine.ts");
  assert.deepEqual(offenders.map((o) => o.path), []);
  const site = sources.find((s) => s.path === "src/engine.ts");
  assert.ok(site && pattern.test(site.text), "gate self-check failed: startRun insert not found");
});

test("chokepoint: nothing outside the worker/claim path touches lease columns", () => {
  // Lease writes are confined to: the claim/reclaim SQL (db/schema.sql),
  // the worker (heartbeat + terminal writes), and state.ts (guarded helpers).
  const pattern = /set[\s\S]{0,200}lease_expires_at\s*=/i;
  const allowed = new Set([
    "src/worker.ts",
    "src/state.ts",
    "db/schema.sql",
    "db/migrations/003_failed_terminalization.sql",
  ]);
  const offenders = sources.filter((s) => pattern.test(s.text) && !allowed.has(s.path));
  assert.deepEqual(offenders.map((o) => o.path), []);
});
