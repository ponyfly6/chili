import { existsSync } from "node:fs";
import {
  SandboxLaunchRefusedError,
  type PreparedSandboxLaunch,
  type SandboxBackend,
  type SandboxLaunchRequest,
  type SandboxPolicy,
} from "../contract.js";
import { HardlinkScanError, scanWriteRootHardlinks, type HardlinkScanLimits } from "../hardlinks.js";
import { createMemoryProbeCache, type SandboxProbeCache } from "../probe-cache.js";
import { MACOS_SANDBOX_EXEC } from "./constants.js";
import { identityMismatch, watchGrants } from "./grant-identity.js";
import { isInside } from "../hardlinks.js";
import { canonicalizeLoosely, exists, normalizeWriteRoot, pathSpellings, topmostMissing } from "./paths.js";
import { compileSeatbeltProfile, type SeatbeltProfileInput } from "./profile.js";
import { probeMacOsSeatbelt } from "./probe.js";
import { reaperArguments } from "./reaper.js";

export { MACOS_SANDBOX_EXEC, MACOS_SEATBELT_BACKEND_VERSION } from "./constants.js";

export interface MacOsSeatbeltBackendOptions {
  /**
   * Seatbelt can scope a listen grant to a port but not to the loopback
   * interface: `localhost:P` also permits binding 0.0.0.0:P and accepting LAN
   * peers, and filtering by peer is impossible because network-inbound is
   * checked at listen() with no peer (both measured in backend.test.ts; real
   * non-loopback peers checked with an OrbStack container). Per the user's
   * decision (decisions.md §8) `port-scoped` is the default: only the approved
   * port, for this command's process tree, with a card that says LAN devices may
   * reach it. `refuse` rejects listen grants as `unsupported_target`.
   */
  listen?: "refuse" | "port-scoped";
  hardlinkScanLimits?: Partial<HardlinkScanLimits>;
  probeCache?: SandboxProbeCache;
}

const defaultProbeCache = createMemoryProbeCache();

export function createMacOsSeatbeltBackend(options: MacOsSeatbeltBackendOptions = {}): SandboxBackend {
  const backend: SandboxBackend = {
    id: "macos-seatbelt",
    probe: (probeOptions) => probeMacOsSeatbelt(backend, {
      cache: options.probeCache ?? defaultProbeCache,
      listen: options.listen ?? "port-scoped",
      ...(options.hardlinkScanLimits ? { hardlinkScanLimits: options.hardlinkScanLimits } : {}),
    }, probeOptions),
    prepareLaunch: (request) => prepareLaunch(request, options),
  };
  return backend;
}

async function prepareLaunch(request: SandboxLaunchRequest, options: MacOsSeatbeltBackendOptions): Promise<PreparedSandboxLaunch> {
  if (process.platform !== "darwin" || !existsSync(MACOS_SANDBOX_EXEC)) {
    throw new SandboxLaunchRefusedError("backend_unavailable", "macOS Seatbelt is not available on this host.");
  }
  if (request.signal?.aborted) throw abortError();
  const { input, offline } = normalizePolicy(request.policy, options.listen ?? "port-scoped");

  let scanned;
  try {
    scanned = await scanWriteRootHardlinks({
      writeRoots: [...input.writeRoots, ...(input.privateTmp ? [{ path: input.privateTmp, kind: "tree" as const }] : [])],
      readOnly: [...input.protectedExisting, ...input.denyRead.map((path) => ({ path, kind: "tree" as const }))],
      ...(options.hardlinkScanLimits ? { limits: options.hardlinkScanLimits } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    });
  } catch (error) {
    if (error instanceof HardlinkScanError) {
      if (error.reason === "aborted") throw abortError();
      throw new SandboxLaunchRefusedError("backend_unavailable", `Restricted Bash is unavailable for these write roots: ${error.message}`);
    }
    throw error;
  }
  const compiled = compileSeatbeltProfile({
    ...input,
    protectedExisting: [...input.protectedExisting, ...scanned.protectedObjects.flatMap((object) => pathSpellings(object.path).map((path) => ({ path, kind: object.kind })))],
  });

  const env: Record<string, string> = { ...request.env, CHILI_SANDBOX: "macos-seatbelt" };
  if (offline) env.CHILI_SANDBOX_NETWORK_DISABLED = "1";
  if (input.privateTmp) Object.assign(env, { TMPDIR: input.privateTmp, TMP: input.privateTmp, TEMP: input.privateTmp });
  const proxyPort = input.network.egressProxyPort;
  if (proxyPort !== undefined) {
    const http = `http://127.0.0.1:${proxyPort}`;
    Object.assign(env, {
      HTTP_PROXY: http, HTTPS_PROXY: http, http_proxy: http, https_proxy: http,
      ALL_PROXY: `socks5h://127.0.0.1:${proxyPort}`, all_proxy: `socks5h://127.0.0.1:${proxyPort}`,
      GIT_SSH_COMMAND: `ssh -o ProxyCommand='/usr/bin/nc -X 5 -x 127.0.0.1:${proxyPort} %h %p'`,
    });
  }
  // Approval is bound to the object, not the name (design §2.1). Checked last, closest to spawn.
  for (const root of request.policy.filesystem.writeRoots) {
    if (!root.identity) continue;
    const reason = identityMismatch(normalizeWriteRoot(root.path), root.identity);
    if (reason) throw new SandboxLaunchRefusedError("not_authorizable", `The approved object changed after approval: ${reason}.`);
  }
  const singleFiles = input.writeRoots.filter((root) => root.kind === "file"
    && !input.writeRoots.some((other) => other.kind === "tree" && isInside(other.path, root.path)));
  const watches = new Set<() => void>();
  if (request.signal?.aborted) throw abortError();
  return {
    backend: "macos-seatbelt",
    executable: MACOS_SANDBOX_EXEC,
    args: [
      "-p", compiled.profile,
      ...compiled.parameters.map(([name, value]) => `-D${name}=${value}`),
      "--",
      ...reaperArguments(env, request.argv),
    ],
    // The command's environment travels in argv (see reaper.ts); the launcher's own is fixed.
    env: { PATH: "/usr/bin:/bin" },
    cwd: request.cwd,
    grants: compiled.grants,
    // Profiles are inline and the reaper ends the tree; only watches to stop.
    cleanup: async () => { for (const stop of watches) stop(); watches.clear(); },
    ...(singleFiles.length ? {
      watchGrantedObjects: (onViolation: Parameters<NonNullable<PreparedSandboxLaunch["watchGrantedObjects"]>>[0]) => {
        const stop = watchGrants(singleFiles, onViolation);
        watches.add(stop);
        return () => { stop(); watches.delete(stop); };
      },
    } : {}),
  };
}

/** Validates and spells every path the way the kernel will see it. */
export function normalizePolicy(policy: SandboxPolicy, listen: "refuse" | "port-scoped" = "port-scoped"): { input: SeatbeltProfileInput; offline: boolean } {
  const { filesystem, network } = policy;
  if (network.lan.length > 0) {
    const target = network.lan[0]!;
    throw new SandboxLaunchRefusedError(
      "unsupported_target",
      `macOS Seatbelt cannot permit a single LAN address (${target.address}:${target.port}); it only distinguishes localhost from all hosts.`,
    );
  }
  const tcpConnect: number[] = [];
  const tcpListen: number[] = [];
  if (network.sessionLoopback?.listen) {
    throw new SandboxLaunchRefusedError("unsupported_target",
      "macOS Seatbelt cannot confine listeners to loopback, so session loopback here covers connections only.");
  }
  for (const grant of network.loopback) {
    if (grant.protocol !== "tcp") {
      throw new SandboxLaunchRefusedError(
        "unsupported_target",
        `macOS Seatbelt cannot confine UDP to localhost:${grant.port}: sending needs an ephemeral bind on every interface.`,
      );
    }
    if (grant.operation === "connect") tcpConnect.push(grant.port);
    else if (listen === "port-scoped") tcpListen.push(grant.port);
    else {
      throw new SandboxLaunchRefusedError(
        "unsupported_target",
        `macOS Seatbelt cannot confine a listener on port ${grant.port} to loopback; LAN hosts could connect.`,
      );
    }
  }
  const protectedExisting: { path: string; kind: "file" | "tree"; except?: readonly string[] }[] = [];
  const protectedAbsent: string[] = [];
  for (const object of filesystem.protectedObjects) {
    const canonical = canonicalizeLoosely(object.path);
    if (exists(canonical)) {
      const except = object.kind === "tree" && object.except?.length ? object.except.flatMap((path) => pathSpellings(path)) : undefined;
      for (const path of pathSpellings(object.path)) protectedExisting.push({ path, kind: object.kind, ...(except ? { except } : {}) });
    } else {
      protectedAbsent.push(topmostMissing(canonical));
    }
  }
  const input: SeatbeltProfileInput = {
    writeRoots: filesystem.writeRoots.map((root) => ({
      path: normalizeWriteRoot(root.path),
      kind: root.kind,
      ...(root.origin ? { origin: root.origin } : {}),
    })),
    ...(filesystem.privateTmp ? { privateTmp: normalizeWriteRoot(filesystem.privateTmp) } : {}),
    denyRead: filesystem.denyRead.flatMap((path) => pathSpellings(path)),
    protectedExisting,
    protectedAbsent,
    protectedAncestors: filesystem.protectedAncestors.map((path) => canonicalizeLoosely(path)),
    network: {
      tcpConnect,
      tcpListen,
      unixSockets: network.unixSockets.map((path) => canonicalizeLoosely(path)),
      ...(network.sessionLoopback?.connect ? { sessionLoopbackConnect: { excludePorts: network.sessionLoopback.excludePorts } } : {}),
      ...(network.egressProxy ? { egressProxyPort: network.egressProxy.port,
        ...(network.egressProxy.mode ? { egressMode: network.egressProxy.mode } : {}),
        ...(network.egressProxy.lanTargets?.length ? { egressLanTargets: network.egressProxy.lanTargets } : {}) } : {}),
    },
  };
  const offline = tcpConnect.length === 0 && tcpListen.length === 0 && network.unixSockets.length === 0 && !network.egressProxy
    && !network.sessionLoopback?.connect;
  return { input, offline };
}

function abortError(): Error {
  const error = new Error("Sandbox launch preparation was aborted.");
  error.name = "AbortError";
  return error;
}
