import { spawn as nodeSpawn } from "node:child_process";
import { win32 } from "node:path";
import { windowsSystemRoot } from "./windows-shell.js";

/**
 * Ends a whole Windows process tree on cancel or timeout (design §5.2, §8.4 前置工作, §11 W1).
 *
 * Windows has no process groups and `ChildProcess.kill()` only terminates the direct child, so
 * a cancelled `bash.exe` would leave its grandchildren running and holding the output pipes.
 * Until the native helper owns every tree through a Job Object (`KILL_ON_JOB_CLOSE`, no
 * breakaway), this uses `taskkill /T /F`, which walks parent-PID links from a live root.
 * Limitation: once the root has exited, taskkill can no longer find its orphans.
 */

export interface WindowsTreeKillChild {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface TaskkillProcessLike {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface TaskkillSpawnOptions {
  cwd: string;
  stdio: "ignore";
  windowsHide: true;
}

export type TaskkillSpawn = (command: string, args: string[], options: TaskkillSpawnOptions) => TaskkillProcessLike;

export type WindowsTreeKillOutcome =
  /** taskkill ended the tree. */
  | "taskkill"
  /** taskkill found no such process (exit 128): the root already exited. */
  | "already-exited"
  /** taskkill was unavailable or failed; only the direct child was killed. */
  | "fallback";

export interface WindowsTreeKillDeps {
  spawnImpl?: TaskkillSpawn;
  systemRoot?: string;
  /** Upper bound for taskkill itself before falling back to the direct-child kill. */
  timeoutMs?: number;
  onFallback?: (event: { pid: number | undefined; reason: string }) => void;
}

/** taskkill's "process not found" exit status. */
const TASKKILL_NOT_FOUND = 128;

export function windowsTaskkillPath(systemRoot: string = windowsSystemRoot(process.env)): string {
  return win32.join(systemRoot, "System32", "taskkill.exe");
}

/** Never throws; resolves once taskkill finished or the fallback ran. */
export function terminateWindowsProcessTree(child: WindowsTreeKillChild, deps: WindowsTreeKillDeps = {}): Promise<WindowsTreeKillOutcome> {
  const pid = child.pid;
  const fallback = (reason: string): WindowsTreeKillOutcome => {
    try { deps.onFallback?.({ pid, reason }); } catch { /* Diagnostics must not change termination. */ }
    try { child.kill(); } catch { /* The child may already be gone. */ }
    return "fallback";
  };
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(fallback("child has no pid"));

  const systemRoot = deps.systemRoot ?? windowsSystemRoot(process.env);
  const spawnImpl = deps.spawnImpl ?? defaultTaskkillSpawn;
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (outcome: () => WindowsTreeKillOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(outcome());
    };
    let taskkill: TaskkillProcessLike;
    try {
      // Absolute path from the system directory, never PATH: a workspace taskkill.exe must not run.
      taskkill = spawnImpl(windowsTaskkillPath(systemRoot), ["/T", "/F", "/PID", String(pid)], {
        cwd: systemRoot,
        stdio: "ignore",
        windowsHide: true,
      });
    } catch (error) {
      finish(() => fallback(`taskkill could not start: ${errorMessage(error)}`));
      return;
    }
    timer = setTimeout(() => finish(() => fallback("taskkill timed out")), Math.max(1, deps.timeoutMs ?? 5_000));
    timer.unref?.();
    taskkill.once("error", (error) => finish(() => fallback(`taskkill failed to start: ${errorMessage(error)}`)));
    taskkill.once("exit", (code) => finish(() => {
      if (code === 0) return "taskkill";
      if (code === TASKKILL_NOT_FOUND) return "already-exited";
      return fallback(`taskkill exited with code ${code ?? "null"}`);
    }));
  });
}

const defaultTaskkillSpawn: TaskkillSpawn = (command, args, options) => nodeSpawn(command, args, options);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
