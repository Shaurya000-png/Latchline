import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultChildSpecs,
  runCombinedSupervisor,
  type SupervisedChildSpec,
} from "../src/combined-main.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleeperChild(name: string): SupervisedChildSpec {
  return {
    name,
    command: process.execPath,
    args: ["-e", "process.on('SIGTERM', () => process.exit(0)); process.on('SIGINT', () => process.exit(0)); setInterval(() => {}, 1000);"],
  };
}

test("defaultChildSpecs defines api, worker, and sweeper without duplicates", () => {
  const specs = defaultChildSpecs();
  assert.deepEqual(
    specs.map((s) => s.name),
    ["api", "worker", "sweeper"],
  );
});

test("runCombinedSupervisor starts all 3 children, propagates SIGTERM, and leaves no orphans", async () => {
  let pids: Record<string, number> = {};
  const supPromise = runCombinedSupervisor({
    children: [sleeperChild("api"), sleeperChild("worker"), sleeperChild("sweeper")],
    shutdownTimeoutMs: 2000,
    onReady: (p) => {
      pids = p;
      setTimeout(() => process.emit("SIGTERM"), 50);
    },
  });

  const code = await supPromise;
  assert.equal(code, 0);
  assert.equal(Object.keys(pids).length, 3);
  for (const pid of Object.values(pids)) {
    assert.equal(isPidAlive(pid), false, `child pid ${pid} must not remain alive`);
  }
});

test("runCombinedSupervisor shuts down remaining children and exits non-zero on child crash", async () => {
  let pids: Record<string, number> = {};
  const crashingWorker: SupervisedChildSpec = {
    name: "worker",
    command: process.execPath,
    args: ["-e", "setTimeout(() => process.exit(2), 60);"],
  };

  const code = await runCombinedSupervisor({
    children: [sleeperChild("api"), crashingWorker, sleeperChild("sweeper")],
    shutdownTimeoutMs: 2000,
    registerSignals: false,
    onReady: (p) => {
      pids = p;
    },
  });

  assert.notEqual(code, 0);
  for (const pid of Object.values(pids)) {
    assert.equal(isPidAlive(pid), false, `remaining child pid ${pid} must be terminated`);
  }
});

test("runCombinedSupervisor shuts down remaining children and exits non-zero on startup failure", async () => {
  let pids: Record<string, number> = {};
  const badChild: SupervisedChildSpec = {
    name: "sweeper",
    command: "__nonexistent_latchline_binary__",
    args: [],
  };

  const code = await runCombinedSupervisor({
    children: [sleeperChild("api"), sleeperChild("worker"), badChild],
    shutdownTimeoutMs: 2000,
    registerSignals: false,
    onReady: (p) => {
      pids = p;
    },
  });

  assert.equal(code, 1);
  for (const pid of Object.values(pids)) {
    assert.equal(isPidAlive(pid), false, `child pid ${pid} must be cleaned up on startup failure`);
  }
});

test("runCombinedSupervisor rejects duplicate child names before spawning", async () => {
  await assert.rejects(
    () =>
      runCombinedSupervisor({
        children: [sleeperChild("api"), sleeperChild("api")],
        registerSignals: false,
      }),
    /duplicate supervised child name: api/,
  );
});

test("runCombinedSupervisor force-kills unresponsive children after shutdownTimeoutMs", async () => {
  let pids: Record<string, number> = {};
  const stubbornChild: SupervisedChildSpec = {
    name: "worker",
    command: process.execPath,
    args: ["-e", "process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); setInterval(() => {}, 1000);"],
  };

  const startedAt = Date.now();
  const code = await runCombinedSupervisor({
    children: [sleeperChild("api"), stubbornChild],
    shutdownTimeoutMs: 250,
    onReady: (p) => {
      pids = p;
      setTimeout(() => process.emit("SIGTERM"), 50);
    },
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(code, 0);
  assert.ok(elapsed < 2000, `supervisor must not hang on unresponsive child (elapsed=${elapsed}ms)`);
  for (const pid of Object.values(pids)) {
    assert.equal(isPidAlive(pid), false, `stubborn child pid ${pid} must be force-killed`);
  }
});

test("runCombinedSupervisor handles repeated SIGTERM/SIGINT signals idempotently", async () => {
  let pids: Record<string, number> = {};
  const code = await runCombinedSupervisor({
    children: [sleeperChild("api"), sleeperChild("worker")],
    shutdownTimeoutMs: 2000,
    onReady: (p) => {
      pids = p;
      setTimeout(() => {
        process.emit("SIGTERM");
        process.emit("SIGTERM");
        process.emit("SIGINT");
      }, 50);
    },
  });

  assert.equal(code, 0);
  for (const pid of Object.values(pids)) {
    assert.equal(isPidAlive(pid), false, `child pid ${pid} must not remain alive`);
  }
});
