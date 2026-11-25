import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildMacOsSeatbeltProfile,
  MACOS_SANDBOX_EXEC_PATH,
  permissionGrantSummaries,
  runProcess,
  type PreparedSandboxLaunch,
  type SandboxBackend,
  type SandboxCapabilities,
  type SandboxLaunchRequest,
  type SandboxPolicy,
} from "@chili/tools";

/**
 * INTERIM macOS backend so the restricted modes run end to end before the
 * seatbelt workstream lands its rewrite (tools/src/sandbox/macos/**). It reuses
 * `buildMacOsSeatbeltProfile` for the base file rules and appends:
 *   - Git working data inside the workspace (objects, refs, index, …);
 *   - approved extra write roots (literal for files, subpath for trees);
 *   - protected objects and ancestors as final denies (last rule wins);
 *   - per-grant network rules; no network rules by default.
 * Known gaps, owned by the seatbelt/files workstreams: run-time hard links,
 * symlink targets inside protected trees, linked worktrees and submodules.
 */
export const INTERIM_SEATBELT_VERSION = "interim-seatbelt-1";

export interface InterimSeatbeltBackendOptions {
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
}

export function createInterimSeatbeltBackend(options: InterimSeatbeltBackendOptions = {}): SandboxBackend {
  const platform = options.platform ?? process.platform;
  const executable = options.sandboxExecPath ?? MACOS_SANDBOX_EXEC_PATH;
  let probed: Promise<SandboxCapabilities> | undefined;
  return {
    id: "macos-seatbelt",
    probe() {
      probed ??= probeSeatbelt(platform, executable).catch((error: unknown) => unavailable(`probe failed: ${error instanceof Error ? error.message : String(error)}`));
      return probed;
    },
    async prepareLaunch(request: SandboxLaunchRequest): Promise<PreparedSandboxLaunch> {
      const capabilities = await this.probe();
      if (!capabilities.available) throw new Error(`macOS Seatbelt is unavailable: ${capabilities.disabledReason ?? "unknown reason"}`);
      const workspace = request.workspaceRoot ?? request.cwd;
      // Long-lived launches (MCP stdio) may leave the private temp directory to the backend.
      const ownedTmp = request.policy.filesystem.privateTmp ? undefined : await realpath(await mkdtemp(join(tmpdir(), "chili-sandbox-")));
      const privateTmp = request.policy.filesystem.privateTmp ?? ownedTmp!;
      const policy = ownedTmp ? { ...request.policy, filesystem: { ...request.policy.filesystem, privateTmp } } : request.policy;
      const profile = buildInterimSeatbeltProfile(policy, workspace);
      const gitPath = join(workspace, ".git");
      const chiliPath = join(workspace, ".chili");
      const definitions = [
        `-DWORKSPACE_ROOT=${workspace}`,
        `-DTEMP_ROOT=${privateTmp}`,
        `-DPROTECTED_GIT=${gitPath}`,
        `-DPROTECTED_GIT_TARGET=${gitMetadataTarget(gitPath)}`,
        `-DPROTECTED_CHILI=${chiliPath}`,
        `-DPROTECTED_CHILI_TARGET=${canonicalOrLogical(chiliPath)}`,
      ];
      const offline = request.policy.network.loopback.length + request.policy.network.unixSockets.length
        + request.policy.network.lan.length === 0 && !request.policy.network.egressProxy;
      return {
        backend: "macos-seatbelt",
        executable,
        args: ["-p", profile, ...definitions, "--", ...request.argv],
        env: {
          ...request.env,
          TMPDIR: privateTmp, TMP: privateTmp, TEMP: privateTmp,
          XDG_CACHE_HOME: join(privateTmp, "cache"),
          CHILI_SANDBOX: "macos-seatbelt",
          ...(offline ? { CHILI_SANDBOX_NETWORK_DISABLED: "1" } : {}),
        },
        cwd: request.cwd,
        grants: policyGrantSummaries(request.policy, workspace),
        async cleanup() {
          // The profile is passed inline; only a backend-created temp directory is removed here.
          if (ownedTmp) await rm(ownedTmp, { recursive: true, force: true });
        },
      };
    },
  };
}

export function buildInterimSeatbeltProfile(policy: SandboxPolicy, workspace: string): string {
  const gitRoot = join(workspace, ".git");
  const primary = policy.filesystem.writeRoots.filter((root) => isWithin(workspace, root.path) && !isWithin(gitRoot, root.path));
  const extra = policy.filesystem.writeRoots.filter((root) => !isWithin(workspace, root.path));
  const gitWritable = policy.filesystem.writeRoots.some((root) => root.path === gitRoot && root.kind === "tree");
  const writablePaths = primary.length === 1 && primary[0]!.path === workspace ? undefined : primary.map((root) => root.path);
  const explicitDenies = policy.filesystem.protectedObjects.filter((object) => object.reason === "explicit-deny").map((object) => object.path);
  const base = buildMacOsSeatbeltProfile(workspace, [], writablePaths,
    policy.filesystem.denyRead.length || explicitDenies.length
      ? { readPaths: [...policy.filesystem.denyRead], writePaths: explicitDenies } : undefined);
  const lines: string[] = [base, "; ---- Chili execution plan (interim adapter) ----"];
  if (gitWritable) {
    lines.push("; Git working data: index, objects, refs, logs, HEAD and stash.");
    lines.push(`(allow file-write* (regex #"^${regexEscape(gitRoot)}/"))`);
  }
  for (const root of extra) {
    assertSafe(root.path);
    lines.push(root.kind === "tree"
      ? `(allow file-write* (subpath "${literal(root.path)}"))`
      : `(allow file-write* (literal "${literal(root.path)}"))`);
  }
  const protectedPaths = new Map<string, "file" | "tree">();
  for (const object of policy.filesystem.protectedObjects) {
    for (const path of aliases(object.path)) protectedPaths.set(path, object.kind === "tree" ? "tree" : protectedPaths.get(path) ?? "file");
  }
  if (protectedPaths.size) {
    lines.push("; Protected objects dominate every allowance above.");
    for (const [path, kind] of protectedPaths) {
      assertSafe(path);
      lines.push(kind === "tree"
        ? `(deny file-write* (subpath "${literal(path)}"))`
        : `(deny file-write* (literal "${literal(path)}"))`);
    }
  }
  if (policy.filesystem.protectedAncestors.length) {
    lines.push("; Write-root anchors and ancestors of protected objects cannot be renamed or removed.");
    for (const path of policy.filesystem.protectedAncestors) {
      assertSafe(path);
      lines.push(`(deny file-write-unlink (literal "${literal(path)}"))`);
    }
  }
  const network = networkRules(policy);
  if (network.length) lines.push("; Network increments approved for this command and its children only.", ...network);
  return `${lines.join("\n")}\n`;
}

function networkRules(policy: SandboxPolicy): string[] {
  const rules: string[] = [];
  for (const grant of policy.network.loopback) {
    const address = `localhost:${grant.port}`;
    if (grant.operation === "connect") {
      rules.push(`(allow network-outbound (remote ip "${address}"))`);
    } else {
      rules.push(`(allow network-bind (local ip "${address}"))`);
      rules.push(`(allow network-inbound (local ip "${address}"))`);
    }
  }
  for (const path of policy.network.unixSockets) {
    assertSafe(path);
    rules.push(`(allow network-outbound (remote unix-socket (path-literal "${literal(path)}")))`);
  }
  if (policy.network.egressProxy) {
    rules.push(`(allow network-outbound (remote ip "localhost:${policy.network.egressProxy.port}"))`);
  }
  if (policy.network.lan.length) throw new Error("macOS Seatbelt cannot restrict LAN grants to one address.");
  return rules;
}

function policyGrantSummaries(policy: SandboxPolicy, workspace: string) {
  return permissionGrantSummaries({
    network: [
      ...policy.network.loopback.map((grant) => ({ kind: "loopback" as const, ...grant })),
      ...policy.network.unixSockets.map((path) => ({ kind: "unix_socket" as const, path })),
      ...(policy.network.egressProxy ? [{ kind: "internet" as const }] : []),
    ],
    write: policy.filesystem.writeRoots.filter((root) => !isWithin(workspace, root.path)),
  });
}

async function probeSeatbelt(platform: NodeJS.Platform, executable: string): Promise<SandboxCapabilities> {
  if (platform !== "darwin") return unavailable(`macOS Seatbelt requires macOS (this host is ${platform})`);
  if (!existsSync(executable)) return unavailable(`${executable} is missing`);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "chili-seatbelt-probe-")));
  try {
    const outside = join(directory, "outside");
    const inside = join(directory, "inside");
    const profile = `(version 1)(deny default)(allow process-exec)(allow process-fork)(allow file-read*)`
      + `(allow file-write* (literal "${literal(inside)}"))`;
    await writeFile(outside, "");
    // Positive: the allowed file is writable. Negative: a sibling and the network are not.
    const result = await runProcess(executable, ["-p", profile, "/bin/sh", "-c",
      `printf ok > '${inside}' && ! printf no > '${outside}' 2>/dev/null && ! /usr/bin/nc -z -w 1 127.0.0.1 9 2>/dev/null`], {
      cwd: directory, timeoutMs: 10_000, maxOutputBytes: 4_096,
    });
    if (result.exitCode !== 0 || readFileSync(inside, "utf8") !== "ok" || readFileSync(outside, "utf8") !== "") {
      return unavailable(`positive/negative probe failed (exit ${result.exitCode ?? result.signal}): ${result.stderr.slice(0, 300)}`);
    }
    return {
      backend: "macos-seatbelt",
      version: `${INTERIM_SEATBELT_VERSION};darwin-${release()}`,
      available: true,
      features: {
        readAll: "supported", writeRoots: "supported", protectedObjects: "supported",
        // Interim: run-time hard links and the pre-launch scan are the seatbelt workstream's (design §4.2).
        hardlinkPrescan: "partial", runtimeHardlinkBlock: "unknown",
        offlineByDefault: "supported", loopbackConnect: "supported", loopbackListen: "supported",
        unixSocketPath: "supported", lan: "unsupported", internetViaProxy: "unsupported", processTree: "supported",
      },
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function unavailable(reason: string): SandboxCapabilities {
  return {
    backend: "macos-seatbelt", version: INTERIM_SEATBELT_VERSION, available: false, disabledReason: reason,
    features: {
      readAll: "unsupported", writeRoots: "unsupported", protectedObjects: "unsupported", hardlinkPrescan: "unsupported",
      runtimeHardlinkBlock: "unsupported", offlineByDefault: "unsupported", loopbackConnect: "unsupported",
      loopbackListen: "unsupported", unixSocketPath: "unsupported", lan: "unsupported", internetViaProxy: "unsupported",
      processTree: "unsupported",
    },
  };
}

function aliases(path: string): string[] {
  const resolved = canonicalOrLogical(path);
  return resolved === path ? [path] : [path, resolved];
}

function gitMetadataTarget(gitPath: string): string {
  try {
    if (!statSync(gitPath).isFile()) return canonicalOrLogical(gitPath);
    const pointer = /^gitdir:\s*(.+?)\s*$/im.exec(readFileSync(gitPath, "utf8"));
    return pointer?.[1] ? canonicalOrLogical(resolve(dirname(gitPath), pointer[1])) : canonicalOrLogical(gitPath);
  } catch {
    return canonicalOrLogical(gitPath);
  }
}

function canonicalOrLogical(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

function isWithin(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);
}

function regexEscape(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&").replaceAll('"', '\\"');
}

function literal(value: string): string {
  return value.replaceAll("\\", "\\\\");
}

function assertSafe(path: string): void {
  if (/[\0\r\n"]/.test(path)) throw new Error(`Path cannot be represented safely in a Seatbelt profile: ${JSON.stringify(path)}`);
}
