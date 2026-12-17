import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface SupervisedChildSpec {
  name: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface SupervisorOptions {
  children?: SupervisedChildSpec[];
  shutdownTimeoutMs?: number;
  registerSignals?: boolean;
  onReady?: (pids: Record<string, number>) => void;
}

export function defaultChildSpecs(nodeExec = process.execPath): SupervisedChildSpec[] {
  return [
    { name: "api", command: nodeExec, args: ["--import", "tsx", "src/api/main.ts"] },
    { name: "worker", command: nodeExec, args: ["--import", "tsx", "src/worker-main.ts"] },
    { name: "sweeper", command: nodeExec, args: ["--import", "tsx", "src/sweeper-main.ts"] },
  ];
}

function terminateChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    // Child may have already exited between check and kill.
  }
}

/**
 * Supervises API, worker, and sweeper child processes in a single Render Free
 * Web Service. Forwards SIGINT/SIGTERM to all children and shuts down the
 * remaining children with a non-zero exit if any child crashes or fails to spawn.
 */
export async function runCombinedSupervisor(opts: SupervisorOptions = {}): Promise<number> {
  const specs = opts.children ?? defaultChildSpecs();
  const shutdownTimeoutMs = opts.shutdownTimeoutMs ?? 5_000;
  const registerSignals = opts.registerSignals ?? true;

  const seenNames = new Set<string>();
  for (const spec of specs) {
    if (seenNames.has(spec.name)) {
      throw new Error(`duplicate supervised child name: ${spec.name}`);
    }
    seenNames.add(spec.name);
  }
  if (specs.length === 0) {
    return 0;
  }

  const active = new Map<string, ChildProcess>();
  const exited = new Set<string>();
  let shuttingDown = false;
  let exitCode = 0;

  return await new Promise<number>((resolve) => {
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (registerSignals) {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
      }
      resolve(exitCode);
    };

    const shutdownAll = (reason: string, code: number, signal: NodeJS.Signals = "SIGTERM") => {
      if (shuttingDown) return;
      shuttingDown = true;
      exitCode = code;
      console.log(`[latchline-supervisor] shutting down (${reason})`);

      for (const [name, child] of active) {
        if (!exited.has(name)) {
          console.log(`[latchline-supervisor] stopping ${name} (pid ${child.pid ?? "unknown"})`);
          terminateChild(child, signal);
        }
      }

      if (exited.size >= specs.length) {
        finish();
        return;
      }

      forceKillTimer = setTimeout(() => {
        for (const [name, child] of active) {
          if (!exited.has(name)) {
            console.error(`[latchline-supervisor] force-killing ${name} (pid ${child.pid ?? "unknown"})`);
            terminateChild(child, "SIGKILL");
          }
        }
        // Give the OS a brief window to reap SIGKILLed children before resolving.
        if (exited.size >= specs.length) {
          finish();
        } else {
          forceKillTimer = setTimeout(finish, 500);
          forceKillTimer.unref?.();
        }
      }, shutdownTimeoutMs);
      forceKillTimer.unref?.();
    };

    const onSigInt = () => shutdownAll("received SIGINT", 0, "SIGINT");
    const onSigTerm = () => shutdownAll("received SIGTERM", 0, "SIGTERM");

    if (registerSignals) {
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);
    }

    const pids: Record<string, number> = {};

    for (const spec of specs) {
      const child = spawn(spec.command, spec.args, {
        stdio: "inherit",
        env: spec.env ? { ...process.env, ...spec.env } : process.env,
        windowsHide: true,
      });

      active.set(spec.name, child);

      if (child.pid !== undefined) {
        pids[spec.name] = child.pid;
        console.log(`[latchline-supervisor] started ${spec.name} (pid ${child.pid})`);
      }

      child.on("error", (err) => {
        exited.add(spec.name);
        console.error(`[latchline-supervisor] ${spec.name} failed to start: ${err.message}`);
        if (!shuttingDown) {
          shutdownAll(`${spec.name} startup failed`, 1);
        } else if (exited.size >= specs.length) {
          finish();
        }
      });

      child.on("exit", (code, sig) => {
        exited.add(spec.name);
        if (shuttingDown) {
          console.log(
            `[latchline-supervisor] stopped ${spec.name} (code=${code ?? "null"}, signal=${sig ?? "null"})`,
          );
          if (exited.size >= specs.length) {
            finish();
          }
        } else {
          console.error(
            `[latchline-supervisor] ${spec.name} exited unexpectedly (code=${code ?? "null"}, signal=${sig ?? "null"})`,
          );
          shutdownAll(`${spec.name} exited unexpectedly`, code && code !== 0 ? code : 1);
        }
      });
    }

    if (Object.keys(pids).length === specs.length) {
      opts.onReady?.(pids);
    }
  });
}

const isEntrypoint =
  process.argv[1] &&
  fileURLToPath(import.meta.url).replace(/\\/g, "/") === process.argv[1].replace(/\\/g, "/");

if (isEntrypoint) {
  runCombinedSupervisor()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("[latchline-supervisor] fatal error:", err);
      process.exit(1);
    });
}
