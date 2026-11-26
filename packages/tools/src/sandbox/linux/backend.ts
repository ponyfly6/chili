/**
 * Linux sandbox backend (design §8.3): bubblewrap + seccomp through the native
 * `chili-linux-sandbox` helper (native/linux-sandbox). Bun only assembles the
 * policy; the helper owns namespaces, mounts, seccomp, the loopback bridges and
 * the Unix-socket broker. There is no Landlock fallback: when the probe fails
 * the backend reports `available: false` and restricted Bash stays disabled.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { chmod, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { objectIdentity, sameObjectIdentity } from "../../execution-plan/identity.js";
import {
  SandboxLaunchRefusedError,
  type PreparedSandboxLaunch,
  type SandboxBackend,
  type SandboxCapabilities,
  type SandboxGrantSummary,
  type SandboxLaunchRequest,
  type SandboxPolicy,
  type SandboxProtectedObject,
  type SandboxWriteTarget,
} from "../contract.js";
import { applySandboxEnablementRule, SANDBOX_PROBE_DEADLINE_MS, sandboxProbeVolumes, weakerSandboxCapabilities, withSandboxProbeDeadline } from "../gate.js";
import { classifyLinuxFailure, classifyProcVersion, PROC_MOUNT_FAILURE, type LinuxFailure, type LinuxHelperInfo } from "./diagnostics.js";
import { readLinuxHelperInfo } from "./helper-process.js";
import {
  chiliHomeBin,
  LINUX_SANDBOX_HELPER_ENV,
  LINUX_SANDBOX_HELPER_NAME,
  linuxHelperIdentity,
  linuxHelperTrustProblem,
  resolveTrustedLinuxHelper,
  sameLinuxHelperIdentity,
  type LinuxHelperIdentity,
} from "./helper-trust.js";
import { runLinuxProbe, type LinuxProbeDetails } from "./probe.js";

export { LINUX_SANDBOX_HELPER_ENV, LINUX_SANDBOX_HELPER_NAME } from "./helper-trust.js";

/**
 * The helper's own environment. It is fixed: the command's environment (which
 * the model can influence, e.g. LD_PRELOAD) travels in `--env-file` and is
 * only applied inside the sandbox, right before exec.
 */
export const LINUX_HELPER_ENV: Readonly<Record<string, string>> = Object.freeze({ PATH: "/usr/bin:/bin", LC_ALL: "C" });
/** How long an unavailable probe result is reused before probing again. */
export const LINUX_UNAVAILABLE_PROBE_TTL_MS = 60_000;

export interface LinuxBwrapBackendOptions {
  /** Absolute path of the helper; defaults to `resolveLinuxSandboxHelper()`. */
  helperPath?: string;
  /** Explicit bubblewrap binary (tests); the helper otherwise only trusts root-owned system paths. */
  bwrapPath?: string;
  /** `main`: after the command exits the rest of its tree gets SIGTERM, then SIGKILL. `all`: wait for the whole tree. */
  treeExit?: "main" | "all";
  killGraceMs?: number;
  /** `helper` (default) scans write roots for hard links at launch; `host` trusts the plan's protected objects. */
  hardlinkPrescan?: "helper" | "host";
  /** Directory for per-launch policy files. */
  tempRoot?: string;
  probeTimeoutMs?: number;
  /** Whole-probe deadline (default `SANDBOX_PROBE_DEADLINE_MS`); a later result counts as unavailable. */
  probeDeadlineMs?: number;
  /**
   * The Host's workspace. Always treated as writable by sandboxed commands, so
   * a helper inside it (e.g. a local npm install under `node_modules`) is never
   * run, not even by the first probe.
   */
  workspaceRoot?: string;
  /** Reuse an unavailable probe result for this long (default 60 s); available results are kept. */
  unavailableProbeTtlMs?: number;
  /** Test seams. */
  platform?: NodeJS.Platform;
  procVersion?: string;
}

/** `prepareLaunch` refusals are the shared contract error, so the Bash runner maps them. */
export const LinuxSandboxRefusal = SandboxLaunchRefusedError;
export type LinuxSandboxRefusal = SandboxLaunchRefusedError;

export interface LinuxSandboxCapabilities extends SandboxCapabilities {
  linux?: LinuxProbeDetails;
}

/** The trusted helper for launches that may write `writable`, if any. */
export function resolveLinuxSandboxHelper(env: NodeJS.ProcessEnv = process.env, writable: readonly string[] = []): string | undefined {
  return resolveTrustedLinuxHelper(writable, env).path;
}

/** Everything a launch with this policy can write (the helper must be outside all of it). */
function writablePaths(policy: SandboxPolicy, workspaceRoot?: string): string[] {
  return [
    ...policy.filesystem.writeRoots.map((root) => root.path),
    ...(policy.filesystem.privateTmp ? [policy.filesystem.privateTmp] : []),
    ...(workspaceRoot ? [workspaceRoot] : []),
  ];
}

/**
 * A `file` approval must name a regular file (or something not yet created), a
 * `tree` approval a directory, and both must still be the approved object.
 * The helper re-checks under its own fds; this refuses early with the contract error.
 */
async function writeTargetRefusal(root: SandboxWriteTarget): Promise<string | undefined> {
  let info: Awaited<ReturnType<typeof lstat>> | undefined;
  try { info = await lstat(root.path); }
  catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))) throw error;
  }
  if (info) {
    const actual = info.isFile() ? "file" : info.isDirectory() ? "directory" : info.isSymbolicLink() ? "symlink" : "special file";
    if (root.kind === "file" && !info.isFile()) return `${root.path} was approved as a single file but is a ${actual}`;
    if (root.kind === "tree" && !info.isDirectory()) return `${root.path} was approved as a directory tree but is a ${actual}`;
  }
  if (root.identity && !sameObjectIdentity(root.identity, await objectIdentity(root.path))) {
    return `${root.path} is no longer the object that was approved; request the call again`;
  }
  return undefined;
}

export function summarizeLinuxGrants(policy: SandboxPolicy): SandboxGrantSummary[] {
  const grants: SandboxGrantSummary[] = [];
  for (const root of policy.filesystem.writeRoots) grants.push({ kind: "write", label: `write ${root.kind === "tree" ? "tree" : "file"} ${root.path}` });
  if (policy.filesystem.privateTmp) grants.push({ kind: "write", label: `private /tmp (${policy.filesystem.privateTmp})` });
  for (const grant of policy.network.loopback) {
    grants.push({ kind: "loopback", label: `${grant.operation} localhost:${grant.port}/${grant.protocol.toUpperCase()}` });
  }
  for (const path of policy.network.unixSockets) grants.push({ kind: "unix_socket", label: `unix socket ${path}` });
  for (const lan of policy.network.lan) grants.push({ kind: "lan", label: `${lan.operation} ${lan.address}:${lan.port}/${lan.protocol.toUpperCase()}` });
  const session = policy.network.sessionLoopback;
  if (session?.connect) {
    grants.push({ kind: "loopback", label: `session loopback: connect to any localhost TCP port except Chili's own (${session.excludePorts.length} excluded)` });
  }
  if (policy.network.egressProxy) {
    grants.push({ kind: "internet", label: `public internet via Chili's managed proxy (127.0.0.1:${policy.network.egressProxy.port})` });
  }
  return grants;
}

/** Targets the helper refuses (`error[unsupported_target]`); checked early so no card promises them. */
export function unsupportedLinuxTarget(policy: SandboxPolicy): string | undefined {
  const lan = policy.network.lan[0];
  if (lan) return `LAN target ${lan.address}:${lan.port} is not supported by the Linux backend yet`;
  const udp = policy.network.loopback.find((grant) => grant.protocol === "udp");
  if (udp) return `loopback UDP port ${udp.port} is not supported by the Linux backend yet`;
  if (!policy.filesystem.readAll) return "restricted read access is not supported by the Linux backend";
  // Decisions §8: the switch only opens connections, on every platform.
  if (policy.network.sessionLoopback?.listen) return "the session loopback switch only opens connections; listening needs a `loopback listen` grant for the command";
  return undefined;
}

/**
 * Absent Git control files Git reads as soon as they exist (pointer files,
 * `config.worktree`, include files). A placeholder would make every Git
 * command fail, so the helper leaves them creatable and the Host checks them
 * after the tree ends (defect D5). `.lock` siblings are never read and keep
 * their placeholders. Must match `reads_when_present` in native mounts.rs.
 */
export function readsWhenPresent(object: SandboxProtectedObject): boolean {
  return object.kind === "file" && (object.reason === "git-control" || object.reason === "git-pointer") && !basename(object.path).endsWith(".lock");
}

/** The read-when-present files of this policy that are absent now, inside a write root, with an existing parent. */
async function absentFilesToWatch(policy: SandboxPolicy): Promise<string[]> {
  const inRoot = (path: string): boolean => policy.filesystem.writeRoots.some((root) => root.kind === "tree" && path.startsWith(`${root.path}/`));
  // An exact grant opens that object (the helper lifts its protection): creating it was approved.
  const granted = new Set(policy.filesystem.writeRoots.filter((root) => root.origin === "grant").map((root) => root.path));
  const watched: string[] = [];
  for (const object of policy.filesystem.protectedObjects) {
    if (!readsWhenPresent(object) || granted.has(object.path) || !inRoot(object.path)) continue;
    const exists = async (path: string) => lstat(path).then(() => true, () => false);
    if (!await exists(object.path) && await exists(dirname(object.path))) watched.push(object.path);
  }
  return watched;
}

function abortError(): Error {
  const error = new Error("Sandbox launch aborted");
  error.name = "AbortError";
  return error;
}

function unavailable(version: string, disabledReason: string, details?: LinuxProbeDetails): LinuxSandboxCapabilities {
  return {
    backend: "linux-bwrap",
    version,
    available: false,
    disabledReason,
    features: {
      readAll: "unknown",
      writeRoots: "unknown",
      protectedObjects: "unknown",
      hardlinkPrescan: "unknown",
      runtimeHardlinkBlock: "unknown",
      offlineByDefault: "unknown",
      loopbackConnect: "unknown",
      loopbackListen: "unknown",
      loopbackUdp: "unsupported",
      unixSocketPath: "unknown",
      lan: "unsupported",
      internetViaProxy: "unknown",
      processTree: "unknown",
    },
    ...(details ? { linux: details } : {}),
  };
}

export interface LinuxProbeOptions {
  signal?: AbortSignal;
  /** Workspace-specific check: the helper must not be writable through these roots. */
  writeRoots?: readonly SandboxWriteTarget[];
  /** Run the file cases on the volume holding this workspace (cached per volume). */
  workspaceRoot?: string;
  /** Probe again even if a result is cached. */
  refresh?: boolean;
}

export function createLinuxBwrapBackend(options: LinuxBwrapBackendOptions = {}): Omit<SandboxBackend, "probe"> & {
  probe(probeOptions?: LinuxProbeOptions): Promise<LinuxSandboxCapabilities>;
} {
  const platform = options.platform ?? process.platform;
  const treeExit = options.treeExit ?? "main";
  const killGraceMs = options.killGraceMs ?? 1_000;
  const hardlinkPrescan = options.hardlinkPrescan ?? "helper";
  const unavailableTtlMs = options.unavailableProbeTtlMs ?? LINUX_UNAVAILABLE_PROBE_TTL_MS;
  /** One probe per volume (`tmp` when no workspace is named). */
  const cachedProbes = new Map<string, { result: Promise<LinuxSandboxCapabilities>; at: number }>();
  /** Set by the probe when this host cannot mount a fresh /proc (restricted containers). */
  let mountProc = true;

  /** The helper for a launch that can write `writable`, or why there is none. */
  /** Identity of the helper the first time it passed every check; later launches must match it. */
  let pinnedHelper: LinuxHelperIdentity | undefined;
  /**
   * Set when the pinned helper changed. Sticky: automatic probes would execute
   * the replaced binary on the host, so only `probe({ refresh: true })` (an
   * explicit re-check, e.g. after reinstalling) clears it.
   */
  let helperChanged: string | undefined;
  /**
   * The helper for a launch that can write `writable`, or why there is none.
   * Runs on every probe and every launch: location, owner, modes, symlinks,
   * this plan's write roots, then the pinned identity.
   */
  const helperFor = (writable: readonly string[]): { path?: string; problem?: string } => {
    let found: { path?: string; problem?: string };
    if (options.helperPath) {
      const problem = linuxHelperTrustProblem(options.helperPath, writable);
      found = problem ? { problem } : { path: options.helperPath };
    } else {
      found = resolveTrustedLinuxHelper(writable);
      if (!found.path && !found.problem) {
        found = { problem: `The Linux sandbox helper (${LINUX_SANDBOX_HELPER_NAME}) was not found. Install it next to the chili executable or in ${chiliHomeBin()}, or point ${LINUX_SANDBOX_HELPER_ENV} at a build.` };
      }
    }
    if (!found.path) return found;
    return pinOrRefuse(found);
  };
  /** Pin the identity at the first full pass; afterwards it must match before every run. */
  const pinOrRefuse = (found: { path?: string; problem?: string }): { path?: string; problem?: string } => {
    if (!found.path) return found;
    let identity: LinuxHelperIdentity;
    try { identity = linuxHelperIdentity(found.path); }
    catch { return { problem: `The Linux sandbox helper ${found.path} disappeared.` }; }
    if (helperChanged) return { problem: helperChanged };
    if (!pinnedHelper) {
      pinnedHelper = identity;
    } else if (!sameLinuxHelperIdentity(pinnedHelper, identity)) {
      // Never run a binary that changed since it was checked.
      helperChanged = `The Linux sandbox helper ${identity.path} changed after it was checked, so it is not run; restricted Bash stays unavailable until the sandbox is probed again explicitly.`;
      cachedProbes.clear();
      return { problem: helperChanged };
    }
    return found;
  };

  const environmentRefusal = (): string | undefined => {
    if (platform !== "linux") return `The Linux sandbox backend only runs on Linux (this is ${platform}).`;
    let procVersion = options.procVersion;
    if (procVersion === undefined) {
      try { procVersion = readFileSync("/proc/version", "utf8"); } catch { procVersion = ""; }
    }
    if (classifyProcVersion(procVersion) === "wsl1") {
      return "WSL1 cannot create the user namespaces the Linux sandbox needs. Use WSL2 for sandboxed commands.";
    }
    return undefined;
  };

  const baseArgs = (): string[] => [
    ...(options.bwrapPath ? ["--bwrap", options.bwrapPath] : []),
    ...(mountProc ? [] : ["--no-proc"]),
    "--tree-exit", treeExit,
    "--kill-grace-ms", String(killGraceMs),
    ...(hardlinkPrescan === "host" ? ["--no-hardlink-prescan"] : []),
  ];

  /** Paths sandboxed commands can write besides a launch's own roots. */
  const alwaysWritable = (): string[] => options.workspaceRoot ? [options.workspaceRoot] : [];

  async function probeOnce(writable: readonly string[], signal?: AbortSignal, volumeBase?: string): Promise<LinuxSandboxCapabilities> {
    const refusal = environmentRefusal();
    if (refusal) return unavailable(`linux-bwrap/${platform}`, refusal);
    // Every static check (owner, modes, symlinks, workspace and write roots) before the helper runs at all.
    const { path: helper, problem } = helperFor(writable);
    if (!helper) return unavailable("linux-bwrap/no-helper", problem ?? "The Linux sandbox helper is unavailable.");
    const beforeSpawn = (): string | undefined => pinOrRefuse({ path: helper }).problem;
    let info: LinuxHelperInfo;
    try { info = await readLinuxHelperInfo(helper, 5_000, beforeSpawn); }
    catch (error) { return unavailable("linux-bwrap/helper-error", error instanceof Error ? error.message : String(error)); }
    const version = `linux-bwrap/${info.helperVersion} ${info.bwrapVersion ?? "no-bwrap"} kernel/${info.kernel}`;
    if (info.wsl1) return unavailable(version, "WSL1 cannot create the user namespaces the Linux sandbox needs. Use WSL2 for sandboxed commands.");
    if (!info.bwrap && !options.bwrapPath) {
      return unavailable(version, classifyLinuxFailure("bubblewrap (bwrap) is not installed").hint);
    }
    const inContainer = existsSync("/.dockerenv") || existsSync("/run/.containerenv");
    const attempt = (withProc: boolean) => runLinuxProbe({
      helperPath: helper,
      extraArgs: [
        ...(options.bwrapPath ? ["--bwrap", options.bwrapPath] : []),
        ...(withProc ? [] : ["--no-proc"]),
        ...(hardlinkPrescan === "host" ? ["--no-hardlink-prescan"] : []),
      ],
      timeoutMs: options.probeTimeoutMs ?? 15_000,
      beforeSpawn,
      ...(signal ? { signal } : {}),
      ...(options.tempRoot ? { tempRoot: options.tempRoot } : {}),
      ...(volumeBase ? { volumeBase } : {}),
    });
    let outcome = await attempt(true);
    if (!outcome.ok && outcome.stderr.includes(PROC_MOUNT_FAILURE)) {
      outcome = await attempt(false);
      if (outcome.ok) outcome.details.procMounted = false;
    }
    if (!outcome.ok) {
      const failure: LinuxFailure = classifyLinuxFailure(outcome.stderr, { info, inContainer });
      return unavailable(version, failure.hint, { ...outcome.details, failure });
    }
    mountProc = outcome.details.procMounted !== false;
    // Required features must be supported; optional ones only refuse their own targets (sandbox/gate.ts).
    return {
      ...applySandboxEnablementRule({ backend: "linux-bwrap", version, available: true, features: outcome.features,
        featureNotes: {
          loopbackUdp: "UDP loopback grants are refused by the helper.",
          lan: "LAN targets are only reachable through Chili's managed egress proxy (TCP, proxy-aware clients).",
        } }),
      linux: { ...outcome.details, info },
    };
  }

  return {
    id: "linux-bwrap",
    async probe(probeOptions: LinuxProbeOptions = {}) {
      if (probeOptions.refresh) {
        helperChanged = undefined;
        pinnedHelper = undefined;
      } else if (helperChanged) {
        return unavailable("linux-bwrap/helper-changed", helperChanged);
      }
      const refusal = environmentRefusal();
      if (refusal) return unavailable(`linux-bwrap/${platform}`, refusal);
      const writable = [...alwaysWritable(), ...(probeOptions.writeRoots?.map((root) => root.path) ?? []),
        ...(probeOptions.workspaceRoot ? [probeOptions.workspaceRoot] : [])];
      // Static trust first: a helper this workspace (or these roots) could have written never runs.
      const { problem: untrusted } = helperFor(writable);
      if (untrusted) return unavailable("linux-bwrap/untrusted-helper", untrusted);
      // Second gate: the file cases run on the workspace's own volume, in a private directory under its .chili/.
      let volume = "tmp";
      let volumeBases: string[] = [];
      if (probeOptions.workspaceRoot) {
        try {
          // The workspace volume always, and `.chili`'s volume too when it lies elsewhere.
          const volumes = sandboxProbeVolumes(probeOptions.workspaceRoot);
          volume = volumes.key;
          volumeBases = volumes.bases;
        } catch (error) {
          return unavailable("linux-bwrap/workspace", `The Linux sandbox probe cannot inspect the workspace ${probeOptions.workspaceRoot}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      let cached = cachedProbes.get(volume);
      const stale = cached && !(await cached.result.then((result) => result.available, () => false))
        && Date.now() - cached.at >= unavailableTtlMs;
      if (!cached || probeOptions.refresh || stale) {
        const entry = { at: Date.now(), result: withSandboxProbeDeadline("linux-bwrap", "linux-bwrap/probe", options.probeDeadlineMs ?? SANDBOX_PROBE_DEADLINE_MS,
          probeOptions.signal, async (signal) => {
            let combined: LinuxSandboxCapabilities | undefined;
            for (const volumeBase of volumeBases.length ? volumeBases : [undefined]) {
              const result = await probeOnce(writable, signal, volumeBase);
              combined = combined ? weakerSandboxCapabilities(combined, result) as LinuxSandboxCapabilities : result;
              if (!combined.available) break;
            }
            return combined!;
          }) as Promise<LinuxSandboxCapabilities> };
        cached = entry;
        cachedProbes.set(volume, entry);
        // A failed or aborted probe must not stay cached at all.
        entry.result.catch(() => { if (cachedProbes.get(volume) === entry) cachedProbes.delete(volume); });
      }
      const base = await cached.result;
      if (!base.available) return base;
      // Never cached: the helper must not be writable from this workspace and must still be the pinned binary.
      const { problem } = helperFor(writable);
      return problem ? { ...base, available: false, disabledReason: problem } : base;
    },
    async prepareLaunch(request: SandboxLaunchRequest): Promise<PreparedSandboxLaunch> {
      if (request.signal?.aborted) throw abortError();
      const refusal = environmentRefusal();
      if (refusal) throw new SandboxLaunchRefusedError("backend_unavailable", refusal);
      const { path: helper, problem } = helperFor([...alwaysWritable(), ...writablePaths(request.policy, request.workspaceRoot)]);
      if (!helper) throw new SandboxLaunchRefusedError("backend_unavailable", problem ?? "The Linux sandbox helper is unavailable.");
      const unsupported = unsupportedLinuxTarget(request.policy);
      if (unsupported) throw new SandboxLaunchRefusedError("unsupported_target", unsupported);
      for (const root of request.policy.filesystem.writeRoots) {
        const mismatch = await writeTargetRefusal(root);
        if (mismatch) throw new SandboxLaunchRefusedError("not_authorizable", mismatch);
      }
      if (request.argv.length === 0) throw new Error("Sandbox launch needs a command");

      const dir = await mkdtemp(join(options.tempRoot ?? tmpdir(), "chili-linux-policy-"));
      await chmod(dir, 0o700);
      const policyFile = join(dir, "policy.json");
      await writeFile(policyFile, JSON.stringify(request.policy), { mode: 0o600 });
      // The command's environment is data for the helper, not the helper's environment.
      const envFile = join(dir, "env.json");
      await writeFile(envFile, JSON.stringify(request.env), { mode: 0o600 });
      const watchAbsentAfterExit = await absentFilesToWatch(request.policy);
      let cleaned = false;
      return {
        backend: "linux-bwrap",
        executable: helper,
        args: ["run", "--policy-file", policyFile, "--env-file", envFile, "--cwd", request.cwd, ...baseArgs(), "--", ...request.argv],
        env: { ...LINUX_HELPER_ENV },
        cwd: request.cwd,
        grants: summarizeLinuxGrants(request.policy),
        ...(watchAbsentAfterExit.length ? { watchAbsentAfterExit } : {}),
        async cleanup() {
          if (cleaned) return;
          cleaned = true;
          await rm(dir, { recursive: true, force: true });
        },
      };
    },
  };
}
