import { win32 } from "node:path";
import type { PlanRefusalKind, PreparedSandboxLaunch, SandboxBackend, SandboxCapabilities, SandboxLaunchRequest } from "../contract.js";
import {
  assessGitBashPath,
  classifyWslLauncher,
  createGitBashLocator,
  defaultWindowsShellHost,
  windowsEnvValue,
  type GitBashLocation,
  type WindowsShellHost,
} from "../../windows-shell.js";
import {
  isDriveAbsoluteWindowsPath,
  isWindowsShellBasename,
  runWindowsHelperProcess,
  summarizeWindowsGrants,
  windowsHelperProbeArgs,
  windowsHelperRunArgs,
  windowsLaunchEnv,
  writeWindowsLaunchFile,
  WINDOWS_HELPER_LAUNCH_SCHEMA,
  type WindowsHelperRunner,
} from "./helper-command.js";
import {
  capabilitiesFromWindowsProbe,
  parseWindowsHelperProbe,
  unavailableWindowsCapabilities,
  type WindowsHelperProbeReport,
} from "./probe-report.js";

/**
 * Windows sandbox backend (design §8, §8.4): Bun only probes the native helper and assembles
 * its command line; tokens, ACLs, Job Objects and WFP live in `chili-windows-helper.exe`.
 * Until the helper proves every mandatory boundary, `probe` reports `available: false`.
 */

export const WINDOWS_HELPER_EXECUTABLE = "chili-windows-helper.exe";
export const WINDOWS_HELPER_PATH_ENV = "CHILI_WINDOWS_HELPER_PATH";
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const STDERR_TAIL_CHARS = 500;

export interface WindowsHelperBackendOptions {
  platform?: NodeJS.Platform;
  /** Fixed helper location; skips `locateHelper`. */
  helperPath?: string;
  locateHelper?: () => Promise<string | undefined>;
  runHelper?: WindowsHelperRunner;
  locateGitBash?: (options: { workspaceRoots: readonly string[] }) => Promise<GitBashLocation>;
  /** Host used for Git Bash validation and the default helper lookup. */
  shellHost?: WindowsShellHost;
  probeTimeoutMs?: number;
  /** Parent directory of per-launch description files. */
  tmpDir?: string;
}

export interface WindowsHelperProbeState {
  capabilities: SandboxCapabilities;
  helperPath?: string;
  gitBash?: GitBashLocation;
  report?: WindowsHelperProbeReport;
  probedAt: number;
}

export interface WindowsHelperBackend extends SandboxBackend {
  readonly id: "windows-helper";
  /** The most recent completed probe, including the helper's per-check diagnostics. */
  lastProbe(): WindowsHelperProbeState | undefined;
}

export type WindowsSandboxRefusalKind = Extract<PlanRefusalKind, "backend_unavailable" | "unsupported_target">;

export class WindowsSandboxBackendError extends Error {
  readonly kind: WindowsSandboxRefusalKind;

  constructor(kind: WindowsSandboxRefusalKind, message: string) {
    super(message);
    this.name = "WindowsSandboxBackendError";
    this.kind = kind;
  }
}

export function createWindowsHelperBackend(options: WindowsHelperBackendOptions = {}): WindowsHelperBackend {
  const platform = options.platform ?? process.platform;
  const shellHost = options.shellHost ?? defaultWindowsShellHost();
  const runHelper = options.runHelper ?? runWindowsHelperProcess;
  const probeTimeoutMs = Math.max(1, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  let cachedLocator: ReturnType<typeof createGitBashLocator> | undefined;
  const gitBashLocator = options.locateGitBash
    ?? ((locateOptions: { workspaceRoots: readonly string[] }) => (cachedLocator ??= createGitBashLocator({ host: shellHost })).locate(locateOptions.workspaceRoots));
  const locateHelper = options.helperPath !== undefined
    ? async () => options.helperPath
    : options.locateHelper ?? (() => locateDefaultHelper(shellHost));

  let last: WindowsHelperProbeState | undefined;
  let inflight: Promise<WindowsHelperProbeState> | undefined;

  const unavailable = (reason: string, extra: Partial<WindowsHelperProbeState> = {}, status: "unknown" | "unsupported" = "unknown"): WindowsHelperProbeState => ({
    ...extra,
    capabilities: unavailableWindowsCapabilities(reason, status),
    probedAt: Date.now(),
  });

  const runProbe = async (signal: AbortSignal | undefined): Promise<WindowsHelperProbeState> => {
    if (platform !== "win32") return unavailable("windows-helper only runs on win32", {}, "unsupported");
    let helperPath: string | undefined;
    try {
      helperPath = await locateHelper();
    } catch (error) {
      return unavailable(`Chili Windows sandbox helper lookup failed: ${errorMessage(error)}`);
    }
    if (!helperPath) {
      return unavailable(`Chili Windows sandbox helper (${WINDOWS_HELPER_EXECUTABLE}) is not installed; restricted Bash is disabled. Switch to full access to run commands without the sandbox.`);
    }
    throwIfAborted(signal);

    let gitBash: GitBashLocation;
    try {
      gitBash = await gitBashLocator({ workspaceRoots: [] });
    } catch (error) {
      return unavailable(`Git Bash lookup failed: ${errorMessage(error)}`, { helperPath });
    }
    if (!gitBash.ok) return unavailable(gitBash.message, { helperPath, gitBash });
    throwIfAborted(signal);

    const result = await runHelper([helperPath, ...windowsHelperProbeArgs()], { timeoutMs: probeTimeoutMs, ...(signal ? { signal } : {}) });
    throwIfAborted(signal);
    if (result.timedOut) return unavailable(`Windows helper probe timed out after ${probeTimeoutMs} ms`, { helperPath, gitBash });
    if (result.error) return unavailable(`Windows helper could not run: ${result.error}`, { helperPath, gitBash });
    if (result.exitCode !== 0) {
      const tail = result.stderr.trim().slice(-STDERR_TAIL_CHARS);
      return unavailable(`Windows helper probe exited with code ${result.exitCode ?? "null"}${tail ? `: ${tail}` : ""}`, { helperPath, gitBash });
    }
    const parsed = parseWindowsHelperProbe(result.stdout);
    if (!parsed.ok) return unavailable(`Windows helper probe returned an invalid report: ${parsed.reason}`, { helperPath, gitBash });
    return { capabilities: capabilitiesFromWindowsProbe(parsed.report), helperPath, gitBash, report: parsed.report, probedAt: Date.now() };
  };

  const probeState = async (signal: AbortSignal | undefined): Promise<WindowsHelperProbeState> => {
    throwIfAborted(signal);
    if (!signal && inflight) return inflight;
    const attempt = runProbe(signal).catch((error: unknown) => {
      if (isAbortError(error)) throw error;
      // Fail closed: an unexpected probe failure can never enable restricted Bash.
      return unavailable(`Windows helper probe failed: ${errorMessage(error)}`);
    });
    if (!signal) inflight = attempt;
    try {
      const state = await attempt;
      last = state;
      return state;
    } finally {
      if (inflight === attempt) inflight = undefined;
    }
  };

  return {
    id: "windows-helper",
    lastProbe: () => last,

    async probe(probeOptions) {
      return (await probeState(probeOptions?.signal)).capabilities;
    },

    async prepareLaunch(request: SandboxLaunchRequest): Promise<PreparedSandboxLaunch> {
      throwIfAborted(request.signal);
      const state = last ?? await probeState(request.signal);
      throwIfAborted(request.signal);
      if (!state.capabilities.available || !state.helperPath) {
        throw new WindowsSandboxBackendError("backend_unavailable", state.capabilities.disabledReason ?? "Windows sandbox backend is unavailable");
      }

      const argv = await validatedArgv(request, shellHost);
      if (!isDriveAbsoluteWindowsPath(request.cwd)) {
        throw new WindowsSandboxBackendError("unsupported_target", `cwd must be an absolute Windows path: ${request.cwd}`);
      }
      throwIfAborted(request.signal);

      const written = await writeWindowsLaunchFile(
        { schema: WINDOWS_HELPER_LAUNCH_SCHEMA, argv, cwd: request.cwd, policy: request.policy },
        ...(options.tmpDir ? [options.tmpDir] : []),
      );
      if (request.signal?.aborted) {
        await written.cleanup();
        throwIfAborted(request.signal);
      }
      return {
        backend: "windows-helper",
        executable: state.helperPath,
        args: windowsHelperRunArgs(written.file),
        env: windowsLaunchEnv(request.env, request.policy.filesystem.privateTmp),
        cwd: request.cwd,
        grants: summarizeWindowsGrants(request.policy),
        cleanup: written.cleanup,
      };
    },
  };
}

/** argv[0] must be an absolute, non-WSL executable; a shell must be the trusted Git Bash. */
async function validatedArgv(request: SandboxLaunchRequest, host: WindowsShellHost): Promise<string[]> {
  const [executable, ...rest] = request.argv;
  if (executable === undefined || executable.length === 0) {
    throw new WindowsSandboxBackendError("unsupported_target", "launch argv is empty");
  }
  if (!isDriveAbsoluteWindowsPath(executable)) {
    throw new WindowsSandboxBackendError("unsupported_target", `argv[0] must be an absolute Windows path: ${executable}`);
  }
  const wsl = classifyWslLauncher(executable, host.env);
  if (wsl) {
    throw new WindowsSandboxBackendError("unsupported_target", `WSL launchers cannot run in the Windows sandbox (${wsl.detail}): ${executable}`);
  }
  if (!isWindowsShellBasename(executable)) return [executable, ...rest];

  const writeRoots = [
    ...request.policy.filesystem.writeRoots.map((root) => root.path),
    ...(request.policy.filesystem.privateTmp ? [request.policy.filesystem.privateTmp] : []),
  ];
  const assessment = await assessGitBashPath(executable, { workspaceRoots: writeRoots, host });
  if (!assessment.ok) {
    throw new WindowsSandboxBackendError(
      "unsupported_target",
      `${executable} is not a trusted Git Bash (${assessment.rejected}${assessment.detail ? `: ${assessment.detail}` : ""})`,
    );
  }
  // Pin the resolved file so a later link swap cannot change which shell the helper starts.
  return [assessment.path, ...rest];
}

async function locateDefaultHelper(host: WindowsShellHost): Promise<string | undefined> {
  const configured = windowsEnvValue(host.env, WINDOWS_HELPER_PATH_ENV);
  if (configured) return isDriveAbsoluteWindowsPath(configured) && await host.fileExists(configured) ? configured : undefined;
  const bundled = win32.join(win32.dirname(process.execPath), WINDOWS_HELPER_EXECUTABLE);
  return await host.fileExists(bundled) ? bundled : undefined;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error("Windows sandbox operation aborted");
  error.name = "AbortError";
  throw error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
