import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import type { SandboxGrantSummary, SandboxPolicy } from "../contract.js";

/** Launch description the helper reads with `run --launch-file <file>`. */
export const WINDOWS_HELPER_LAUNCH_SCHEMA = "chili.windows-helper.launch/v1";

export interface WindowsHelperLaunchFile {
  schema: typeof WINDOWS_HELPER_LAUNCH_SCHEMA;
  argv: readonly string[];
  cwd: string;
  policy: SandboxPolicy;
}

export interface WindowsHelperRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the helper could not be started at all. */
  error?: string;
}

export type WindowsHelperRunner = (
  argv: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<WindowsHelperRunResult>;

const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

export function windowsHelperProbeArgs(): string[] {
  return ["probe", "--json"];
}

export function windowsHelperRunArgs(launchFile: string): string[] {
  return ["run", "--launch-file", launchFile];
}

/**
 * Runs the helper with bounded output. Resolves (never rejects) on exit, spawn failure,
 * timeout or abort; a timeout or abort resolves at once instead of waiting for pipe EOF.
 */
export const runWindowsHelperProcess: WindowsHelperRunner = (argv, options) => new Promise((resolve) => {
  const [command, ...args] = argv;
  if (!command) {
    resolve({ exitCode: null, stdout: "", stderr: "", timedOut: false, error: "empty helper argv" });
    return;
  }
  let settled = false;
  let timedOut = false;
  const stdout = new BoundedText(MAX_STDOUT_BYTES);
  const stderr = new BoundedText(MAX_STDERR_BYTES);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  } catch (error) {
    resolve({ exitCode: null, stdout: "", stderr: "", timedOut: false, error: errorMessage(error) });
    return;
  }
  const finish = (exitCode: number | null, error?: string): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    resolve({ exitCode, stdout: stdout.text(), stderr: stderr.text(), timedOut, ...(error ? { error } : {}) });
  };
  const stop = (): void => {
    try { child.kill("SIGKILL"); } catch { /* Already gone. */ }
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  const onAbort = (): void => { stop(); finish(null, "aborted"); };
  const timer = setTimeout(() => { timedOut = true; stop(); finish(null); }, Math.max(1, options.timeoutMs));
  child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  child.once("error", (error) => finish(null, errorMessage(error)));
  child.once("close", (code) => finish(code));
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });
});

class BoundedText {
  private readonly chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly max: number) {}

  push(chunk: Buffer): void {
    if (this.size >= this.max) return;
    const room = this.max - this.size;
    const slice = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
    this.chunks.push(slice);
    this.size += slice.byteLength;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

/** What the compiled launch actually opens; approval cards are generated from these lines. */
export function summarizeWindowsGrants(policy: SandboxPolicy): SandboxGrantSummary[] {
  const grants: SandboxGrantSummary[] = [];
  for (const root of policy.filesystem.writeRoots) {
    grants.push({ kind: "write", label: `write ${root.kind === "tree" ? "tree" : "file"} ${root.path}` });
  }
  if (policy.filesystem.privateTmp) {
    grants.push({ kind: "write", label: `write tree ${policy.filesystem.privateTmp} (private temp)` });
  }
  for (const grant of policy.network.loopback) {
    grants.push({ kind: "loopback", label: `loopback ${grant.operation} localhost:${grant.port}/${grant.protocol.toUpperCase()}` });
  }
  for (const socket of policy.network.unixSockets) {
    grants.push({ kind: "unix_socket", label: `unix socket ${socket}` });
  }
  for (const grant of policy.network.lan) {
    grants.push({ kind: "lan", label: `lan ${grant.operation} ${grant.address}:${grant.port}/${grant.protocol.toUpperCase()}` });
  }
  if (policy.network.egressProxy) {
    grants.push({ kind: "internet", label: `internet via managed proxy localhost:${policy.network.egressProxy.port} (lease ${policy.network.egressProxy.leaseId})` });
  }
  return grants;
}

/** Returns env with TMP/TEMP pointed at the private temp dir, dropping other spellings of those names. */
export function windowsLaunchEnv(env: Readonly<Record<string, string>>, privateTmp: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (privateTmp && (upper === "TMP" || upper === "TEMP")) continue;
    result[key] = value;
  }
  if (privateTmp) {
    result.TMP = privateTmp;
    result.TEMP = privateTmp;
  }
  return result;
}

export interface WrittenLaunchFile {
  directory: string;
  file: string;
  cleanup(): Promise<void>;
}

/** Writes the launch description to a fresh private directory; cleanup is idempotent. */
export async function writeWindowsLaunchFile(content: WindowsHelperLaunchFile, baseDir: string = tmpdir()): Promise<WrittenLaunchFile> {
  const directory = await mkdtemp(join(baseDir, "chili-windows-launch-"));
  const file = join(directory, "launch.json");
  let removal: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    removal ??= rm(directory, { recursive: true, force: true });
    return removal;
  };
  try {
    await writeFile(file, `${JSON.stringify(content)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { directory, file, cleanup };
}

const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;

export function isDriveAbsoluteWindowsPath(path: string): boolean {
  return DRIVE_ABSOLUTE.test(path);
}

/** Basenames that make argv[0] the shell and therefore subject to the Git Bash checks. */
export function isWindowsShellBasename(path: string): boolean {
  return ["bash", "bash.exe", "sh", "sh.exe"].includes(win32.basename(path).toLowerCase());
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
