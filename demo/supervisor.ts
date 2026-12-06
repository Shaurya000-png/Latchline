// Spawns worker processes and murders them. The supervisor stands in for two
// things at once: the process manager that keeps workers alive in production,
// and the chaos monkey that proves they don't need to stay alive.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { dim, red } from "../src/paint.js";

const workerEntry = join(dirname(fileURLToPath(import.meta.url)), "worker-main.ts");

export interface WorkerHandle {
  proc: ChildProcess;
  name: string;
}

let counter = 0;

export function spawnWorker(env: Record<string, string>): WorkerHandle {
  counter++;
  const name = `w${counter}`;
  const proc = spawn(process.execPath, ["--import", "tsx", workerEntry], {
    env: { ...process.env, ...env, WORKER_ID: name },
    stdio: ["ignore", "inherit", "inherit"],
  });
  return { proc, name };
}

/** SIGKILL — no warning, no cleanup, no goodbye. The lease does the mourning. */
export function killWorker(w: WorkerHandle, reason: string): void {
  console.log(red(`\n[supervisor] SIGKILL ${w.name} (pid ${w.proc.pid}) — ${reason}`));
  w.proc.kill("SIGKILL");
}

export function stopAll(workers: WorkerHandle[]): void {
  for (const w of workers) {
    if (!w.proc.killed) {
      console.log(dim(`[supervisor] stopping ${w.name}`));
      w.proc.kill("SIGKILL");
    }
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
