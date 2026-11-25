/**
 * Linux sandbox backend (design §8.3): bubblewrap + seccomp through the native
 * `chili-linux-sandbox` helper (native/linux-sandbox). Bun only assembles the
 * policy; the helper owns namespaces, mounts, seccomp, the loopback bridges and
 * the Unix-socket broker. There is no Landlock fallback: when the probe fails
 * the backend reports `available: false` and restricted Bash stays disabled.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  PreparedSandboxLaunch,
  SandboxBackend,
  SandboxCapabilities,
  SandboxGrantSummary,
  SandboxLaunchRequest,
  SandboxPolicy,
} from "../contract.js";
import { classifyLinuxFailure, classifyProcVersion, PROC_MOUNT_FAILURE, type LinuxFailure, type LinuxHelperInfo } from "./diagnostics.js";
import { readLinuxHelperInfo } from "./helper-process.js";
import { runLinuxProbe, type LinuxProbeDetails } from "./probe.js";

export const LINUX_SANDBOX_HELPER_ENV = "CHILI_LINUX_SANDBOX_HELPER";
export const LINUX_SANDBOX_HELPER_NAME = "chili-linux-sandbox";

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
  /** Test seams. */
  platform?: NodeJS.Platform;
  procVersion?: string;
}

/** Thrown by `prepareLaunch` for grants the Linux backend cannot enforce yet (maps to PlanRefusalKind). */
export class LinuxSandboxRefusal extends Error {
  readonly kind: "unsupported_target" | "backend_unavailable";
  constructor(kind: "unsupported_target" | "backend_unavailable", message: string) {
    super(message);
    this.name = "LinuxSandboxRefusal";
    this.kind = kind;
  }
}

export interface LinuxSandboxCapabilities extends SandboxCapabilities {
  linux?: LinuxProbeDetails;
}

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Helper lookup order: `$CHILI_LINUX_SANDBOX_HELPER`, next to the running
 * executable (packaged CLI), then the in-repo cargo build output.
 */
export function resolveLinuxSandboxHelper(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env[LINUX_SANDBOX_HELPER_ENV];
  if (fromEnv) return isExecutableFile(fromEnv) ? resolve(fromEnv) : undefined;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(dirname(process.execPath), LINUX_SANDBOX_HELPER_NAME),
    resolve(here, "../../../../../native/linux-sandbox/target/release", LINUX_SANDBOX_HELPER_NAME),
    resolve(here, "../../../../../native/linux-sandbox/target/debug", LINUX_SANDBOX_HELPER_NAME),
  ];
  return candidates.find(isExecutableFile);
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
  return undefined;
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
      unixSocketPath: "unknown",
      lan: "unsupported",
      internetViaProxy: "unknown",
      processTree: "unknown",
    },
    ...(details ? { linux: details } : {}),
  };
}

export function createLinuxBwrapBackend(options: LinuxBwrapBackendOptions = {}): SandboxBackend & {
  probe(probeOptions?: { signal?: AbortSignal; refresh?: boolean }): Promise<LinuxSandboxCapabilities>;
} {
  const platform = options.platform ?? process.platform;
  const treeExit = options.treeExit ?? "main";
  const killGraceMs = options.killGraceMs ?? 1_000;
  const hardlinkPrescan = options.hardlinkPrescan ?? "helper";
  let cachedProbe: Promise<LinuxSandboxCapabilities> | undefined;
  /** Set by the probe when this host cannot mount a fresh /proc (restricted containers). */
  let mountProc = true;

  const helperPath = (): string | undefined => options.helperPath ?? resolveLinuxSandboxHelper();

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

  async function probeOnce(signal?: AbortSignal): Promise<LinuxSandboxCapabilities> {
    const refusal = environmentRefusal();
    if (refusal) return unavailable(`linux-bwrap/${platform}`, refusal);
    const helper = helperPath();
    if (!helper) {
      return unavailable("linux-bwrap/no-helper", `The Linux sandbox helper (${LINUX_SANDBOX_HELPER_NAME}) was not found. Build it with \`cargo build --release\` in native/linux-sandbox or set ${LINUX_SANDBOX_HELPER_ENV}.`);
    }
    let info: LinuxHelperInfo;
    try { info = await readLinuxHelperInfo(helper); }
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
      ...(signal ? { signal } : {}),
      ...(options.tempRoot ? { tempRoot: options.tempRoot } : {}),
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
    const features = outcome.features;
    const mandatory = (Object.keys(features) as Array<keyof typeof features>).filter((key) => key !== "lan");
    const missing = mandatory.filter((key) => features[key] !== "supported");
    return {
      backend: "linux-bwrap",
      version,
      available: missing.length === 0,
      ...(missing.length ? { disabledReason: `Linux sandbox probe failed for: ${missing.join(", ")}` } : {}),
      features,
      linux: { ...outcome.details, info },
    };
  }

  return {
    id: "linux-bwrap",
    probe(probeOptions: { signal?: AbortSignal; refresh?: boolean } = {}) {
      if (!cachedProbe || probeOptions.refresh) {
        cachedProbe = probeOnce(probeOptions.signal);
        // A failed or aborted probe must not stay cached forever.
        cachedProbe.catch(() => { cachedProbe = undefined; });
      }
      return cachedProbe;
    },
    async prepareLaunch(request: SandboxLaunchRequest): Promise<PreparedSandboxLaunch> {
      if (request.signal?.aborted) throw abortError();
      const refusal = environmentRefusal();
      if (refusal) throw new LinuxSandboxRefusal("backend_unavailable", refusal);
      const helper = helperPath();
      if (!helper) throw new LinuxSandboxRefusal("backend_unavailable", `The Linux sandbox helper (${LINUX_SANDBOX_HELPER_NAME}) was not found.`);
      const unsupported = unsupportedLinuxTarget(request.policy);
      if (unsupported) throw new LinuxSandboxRefusal("unsupported_target", unsupported);
      if (request.argv.length === 0) throw new Error("Sandbox launch needs a command");

      const dir = await mkdtemp(join(options.tempRoot ?? tmpdir(), "chili-linux-policy-"));
      await chmod(dir, 0o700);
      const policyFile = join(dir, "policy.json");
      await writeFile(policyFile, JSON.stringify(request.policy), { mode: 0o600 });
      let cleaned = false;
      return {
        backend: "linux-bwrap",
        executable: helper,
        args: ["run", "--policy-file", policyFile, "--cwd", request.cwd, ...baseArgs(), "--", ...request.argv],
        env: { ...request.env },
        cwd: request.cwd,
        grants: summarizeLinuxGrants(request.policy),
        async cleanup() {
          if (cleaned) return;
          cleaned = true;
          await rm(dir, { recursive: true, force: true });
        },
      };
    },
  };
}
