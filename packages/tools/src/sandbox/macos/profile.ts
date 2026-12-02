import { dirname } from "node:path";
import type { SandboxGrantSummary } from "../contract.js";
import { isSameOrInside } from "../../git-topology/fs-utils.js";
import { SEATBELT_BASE_POLICY, SEATBELT_MUTATING_FCNTL_DENY, SEATBELT_PNPM_STORE_DENY } from "./base-policy.js";
import { assertRepresentable, regexEscape } from "./paths.js";

/** Fully normalized input: every path is spelled the way the kernel sees it. */
export interface SeatbeltProfileInput {
  writeRoots: readonly { path: string; kind: "file" | "tree"; origin?: "workspace" | "git" | "grant" }[];
  privateTmp?: string;
  /** Every spelling of each deny-read path. */
  denyRead: readonly string[];
  /** Existing protected objects (every spelling); a tree's `except` paths keep their access. */
  protectedExisting: readonly { path: string; kind: "file" | "tree"; except?: readonly string[] }[];
  /** Paths whose creation is refused: the topmost missing ancestor of each absent object. */
  protectedAbsent: readonly string[];
  /** Directories that must not be renamed, deleted or replaced. */
  protectedAncestors: readonly string[];
  network: {
    tcpConnect: readonly number[];
    /** Approved listen ports (port-scoped: Seatbelt cannot confine them to loopback; see backend.ts). */
    tcpListen: readonly number[];
    unixSockets: readonly string[];
    egressProxyPort?: number;
    /** Session loopback: TCP connect to any localhost port except these (Chili's own and the proxy pool). */
    sessionLoopbackConnect?: { excludePorts: readonly number[] };
    /** What the proxy lets through; drives the grant label only (the proxy enforces it). */
    egressMode?: "internet" | "lan";
    egressLanTargets?: readonly string[];
  };
}

export interface CompiledSeatbeltProfile {
  profile: string;
  /** `-D<name>=<value>` definitions consumed by `(param "<name>")`. */
  parameters: readonly (readonly [string, string])[];
  grants: readonly SandboxGrantSummary[];
}

/**
 * Order matters: Seatbelt applies the last matching rule, so every deny that
 * protects an object comes after the allowances it carves out of.
 */
export function compileSeatbeltProfile(input: SeatbeltProfileInput): CompiledSeatbeltProfile {
  const parameters: [string, string][] = [];
  const param = (prefix: string, value: string): string => {
    assertRepresentable(value);
    const name = `${prefix}_${parameters.length}`;
    parameters.push([name, value]);
    return `(param "${name}")`;
  };
  const grants: SandboxGrantSummary[] = [];
  const sections: string[] = [SEATBELT_BASE_POLICY];

  // Reads: whole disk minus explicit denies.
  const denyRead = unique(input.denyRead);
  if (denyRead.length) {
    const filters = denyRead.map((path) => { const p = param("DENY_READ", path); return `(literal ${p}) (subpath ${p})`; });
    sections.push(`; Explicit read denies; renames and links must not create readable aliases either.\n(deny file-read* ${filters.join(" ")})`);
  }

  // Writes.
  const writeLines: string[] = [];
  const linkIsolated: string[] = [];
  const anchorDirectories = new Set<string>();
  for (const root of input.writeRoots) {
    const p = param(root.kind === "tree" ? "WRITE_TREE" : "WRITE_FILE", root.path);
    writeLines.push(root.kind === "tree" ? `(subpath ${p})` : `(literal ${p})`);
    if (root.kind === "tree") anchorDirectories.add(root.path);
    if (root.origin === "grant") linkIsolated.push(root.kind === "tree" ? `(literal ${p}) (subpath ${p})` : `(literal ${p})`);
    grants.push({ kind: "write", label: writeLabel(root) });
  }
  if (input.privateTmp) {
    const p = param("PRIVATE_TMP", input.privateTmp);
    writeLines.push(`(subpath ${p})`);
    anchorDirectories.add(input.privateTmp);
    grants.push({ kind: "write", label: `可写私有临时目录 ${input.privateTmp}` });
  }
  sections.push(writeLines.length
    ? `; Write roots.\n(allow file-write*\n  ${writeLines.join("\n  ")})`
    : "; No write roots are authorized for this launch.");

  // Network: nothing at all unless a grant names it (design §5).
  const networkLines: string[] = [];
  if (input.network.sessionLoopbackConnect) {
    // Measured on macOS: under (deny default) a port deny cannot narrow a filtered "localhost:*" allow,
    // but it can narrow one layered on an unfiltered allow. So: open outbound, close every IP destination
    // and every Unix socket, reopen TCP to this host's own addresses, then close Chili's own ports.
    // The per-port grants, sockets and proxy below come later and still win.
    networkLines.push("(allow network-outbound)");
    networkLines.push('(deny network-outbound (remote ip "*:*"))');
    networkLines.push("(deny network-outbound (remote unix-socket))");
    // Kernel-control connects (AF_SYSTEM, e.g. com.apple.network.statistics) are the other outbound kind
    // the unfiltered allow would admit. system-socket is never allowed, so socket() already fails; this
    // keeps that true even if it ever is. (require-not form would defeat the port excludes below.)
    networkLines.push('(deny network-outbound (control-name-prefix ""))');
    networkLines.push('(allow network-outbound (remote tcp "localhost:*"))');
    for (const port of unique(input.network.sessionLoopbackConnect.excludePorts)) {
      networkLines.push(`(deny network-outbound (remote tcp "localhost:${assertPort(port)}"))`);
    }
    grants.push({ kind: "loopback", label: "会话回环：此命令及其子进程可连接本机回环上的服务（Chili 自有端口除外；只放行连接本机服务；启动监听需另行申请）" });
  }
  for (const port of unique(input.network.tcpConnect)) {
    networkLines.push(`(allow network-outbound (remote tcp "localhost:${assertPort(port)}"))`);
    grants.push({ kind: "loopback", label: `允许本命令及其子进程连接 localhost:${port}/TCP` });
  }
  for (const port of unique(input.network.tcpListen)) {
    networkLines.push(`(allow network-bind (local tcp "localhost:${assertPort(port)}"))`);
    networkLines.push(`(allow network-inbound (local tcp "localhost:${port}"))`);
    grants.push({ kind: "loopback", label: `启动开发服务器并监听 ${port} 端口；如果服务绑定所有网卡，局域网设备也可能访问` });
  }
  for (const path of unique(input.network.unixSockets)) {
    // Exactly this socket, never its directory (design §5 / §8.2).
    networkLines.push(`(allow network-outbound (remote unix-socket (path-literal ${param("UNIX_SOCKET", path)})))`);
    grants.push({ kind: "unix_socket", label: `允许本命令及其子进程连接 Unix socket ${path}` });
  }
  if (input.network.egressProxyPort !== undefined) {
    const port = assertPort(input.network.egressProxyPort);
    networkLines.push(`(allow network-outbound (remote tcp "localhost:${port}"))`);
    // TLS clients verify certificates through these services.
    networkLines.push('(allow mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.trustd.agent") (global-name "com.apple.ocspd"))');
    const lan = (input.network.egressLanTargets ?? []).join("、");
    // The label follows what the lease actually lets through.
    grants.push(input.network.egressMode === "lan"
      ? { kind: "lan", label: `此命令及其子进程只能经 Chili 代理（localhost:${port}）连接已批准的局域网目标${lan ? ` ${lan}` : ""}；公网、本机服务和 Unix socket 仍受限` }
      : { kind: "internet", label: `此命令及其子进程可经 Chili 代理（localhost:${port}）访问任意公网地址${lan ? `和已批准的局域网目标 ${lan}` : ""}；本机服务、其他局域网地址和 Unix socket 仍受限` });
  }
  sections.push(networkLines.length ? `; Network grants.\n${networkLines.join("\n")}` : "; Offline: no network rules.");

  // Protections, last.
  const denies: string[] = [];
  if (denyRead.length) {
    denies.push(`(deny file-write* ${denyRead.map((path) => { const p = param("DENY_READ_WRITE", path); return `(literal ${p}) (subpath ${p})`; }).join(" ")})`);
  }
  for (const object of uniqueBy(input.protectedExisting, (o) => `${o.kind}:${o.path}`)) {
    const p = param("PROTECTED", object.path);
    if (object.kind === "tree" && object.except?.length) {
      // The whole tree except these subtrees (CHILI_HOME's memory/): the root itself, then every path below
      // that is not inside an exception.
      const kept = unique(object.except).map((path) => `(require-not (subpath ${param("PROTECTED_EXCEPT", path)}))`).join(" ");
      denies.push(`(deny file-write* (literal ${p}))`);
      denies.push(`(deny file-write* (require-all (subpath ${p}) ${kept}))`);
      continue;
    }
    denies.push(object.kind === "tree" ? `(deny file-write* (literal ${p}) (subpath ${p}))` : `(deny file-write* (literal ${p}))`);
  }
  for (const path of unique(input.protectedAbsent)) {
    assertRepresentable(path);
    const regex = `^${regexEscape(path)}(/.*)?$`.replaceAll('"', '\\"');
    denies.push(`(deny file-write* (regex #"${regex}"))`);
  }
  if (linkIsolated.length) {
    denies.push(`; Per-command roots must not gain names inside shared roots.\n(deny file-link ${linkIsolated.join(" ")})`);
  }
  // A single-file grant authorizes one object by path. The sandbox may write
  // or delete it (approved deletions, e.g. Memory "forget"), but cannot make
  // the name refer to any other object: no link, no flags/owner/setugid, and
  // only a regular file may be created. Swaps made outside the sandbox are
  // checked before launch and watched during the run (grant-identity.ts).
  const singleFiles = input.writeRoots.filter((root) => root.kind === "file"
    && !input.writeRoots.some((other) => other.kind === "tree" && isSameOrInside(other.path, root.path)));
  for (const root of singleFiles) {
    const p = param("SINGLE_FILE", root.path);
    denies.push(`(deny file-link file-write-flags file-write-owner file-write-setugid (literal ${p}))`);
    denies.push(`(deny file-write-create (require-all (literal ${p}) (require-not (vnode-type REGULAR-FILE))))`);
  }
  // Ancestors of everything protected, inside write roots, plus the roots themselves.
  const protectedPaths = [...denyRead, ...input.protectedExisting.map((o) => o.path), ...input.protectedAbsent];
  const writeTrees = [...input.writeRoots.filter((r) => r.kind === "tree").map((r) => r.path), ...(input.privateTmp ? [input.privateTmp] : [])];
  for (const path of protectedPaths) {
    for (let ancestor = dirname(path); ancestor !== dirname(ancestor); ancestor = dirname(ancestor)) {
      if (!writeTrees.some((root) => isSameOrInside(root, ancestor))) break;
      anchorDirectories.add(ancestor);
    }
  }
  for (const path of input.protectedAncestors) anchorDirectories.add(path);
  for (const path of [...anchorDirectories].sort()) {
    denies.push(`(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal ${param("ANCESTOR", path)})))`);
  }
  denies.push(SEATBELT_PNPM_STORE_DENY, SEATBELT_MUTATING_FCNTL_DENY);
  sections.push(`; Protected objects, aliases and anchors. Keep last.\n${denies.join("\n")}`);

  return { profile: `${sections.join("\n\n")}\n`, parameters, grants };
}

function writeLabel(root: SeatbeltProfileInput["writeRoots"][number]): string {
  const noun = root.kind === "file" ? "文件" : "目录";
  return root.origin === "grant" ? `允许写入区外${noun} ${root.path}` : `可写${noun} ${root.path}`;
}

function assertPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`Invalid port: ${port}`);
  return port;
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function uniqueBy<T>(values: readonly T[], key: (value: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const value of values) if (!seen.has(key(value))) seen.set(key(value), value);
  return [...seen.values()];
}
