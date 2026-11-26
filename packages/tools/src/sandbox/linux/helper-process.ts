/** Spawning the helper for `info` and probe runs (not for sandboxed commands). */
import { spawn } from "node:child_process";
import type { LinuxHelperInfo } from "./diagnostics.js";

export async function readLinuxHelperInfo(helperPath: string, timeoutMs = 5_000, beforeSpawn?: () => string | undefined): Promise<LinuxHelperInfo> {
  const result = await runHelper(helperPath, ["info"], { timeoutMs, ...(beforeSpawn ? { beforeSpawn } : {}) });
  if (result.code !== 0) throw new Error(`chili-linux-sandbox info failed: ${result.stderr.trim()}`);
  return JSON.parse(result.stdout) as LinuxHelperInfo;
}

export interface HelperResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function runHelper(
  helperPath: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal;
    /** Last check right before the helper runs on the host; a returned problem prevents the spawn. */
    beforeSpawn?: () => string | undefined;
  },
): Promise<HelperResult> {
  const problem = options.beforeSpawn?.();
  if (problem) return Promise.reject(new Error(problem));
  return new Promise((resolvePromise, reject) => {
    const child = spawn(helperPath, [...args], {
      cwd: options.cwd ?? "/",
      env: options.env ?? { PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    const onAbort = (): void => { child.kill("SIGKILL"); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ code, signal, stdout, stderr, timedOut });
    });
  });
}

