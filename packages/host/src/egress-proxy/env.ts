import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { posix } from "node:path";
import type { SandboxGrantSummary } from "@chili/tools";
import { formatIpAddress, parseIpLiteral } from "./address-policy.js";

/**
 * Child-process environment for a proxied grant (design §5.1).
 *
 * HTTP(S) clients get `http://127.0.0.1:<port>`; SOCKS-aware clients get
 * `socks5h://` so the proxy, not the sandboxed child, resolves names. SSH is
 * routed with `GIT_SSH_COMMAND` + `ProxyCommand` through a SOCKS5-capable
 * netcat found at a fixed system path.
 */

export type SshProxyTool =
  /** OpenBSD netcat (macOS `/usr/bin/nc`, Debian `nc.openbsd`): `nc -X 5 -x host:port %h %p`. */
  | { kind: "openbsd-nc"; path: string }
  /** Nmap ncat: `ncat --proxy-type socks5 --proxy host:port --proxy-dns remote %h %p`. */
  | { kind: "ncat"; path: string };

export type EgressSshRoute =
  | { status: "proxied"; tool: SshProxyTool; proxyCommand: string }
  | { status: "unavailable"; reason: string };

export interface EgressProxyEnvironment {
  /** Variables to overlay on the sandboxed child's environment (see `applyEgressProxyEnv`). */
  env: Readonly<Record<string, string>>;
  ssh: EgressSshRoute;
  /** Human-readable statements for `PreparedSandboxLaunch.grants`. */
  grants: readonly SandboxGrantSummary[];
}

/** What the proxy behind this env serves, for the grant summaries. */
export interface EgressProxyScope {
  internet: boolean;
  /** Labels of approved LAN targets, e.g. `192.168.1.5:8080`. */
  lanTargets: readonly string[];
}

export interface EgressProxyEnvOptions {
  /** Proxy IP literal as seen from inside the sandbox. Default `127.0.0.1`. Host names are refused. */
  host?: string;
  /**
   * Entries for `NO_PROXY`. Default empty: every proxy-aware request goes through
   * the proxy. Pass separately approved loopback targets here so those clients
   * connect directly (the proxy itself never forwards to them).
   */
  noProxy?: readonly string[];
  /** SSH ProxyCommand tool; `null` disables SSH routing; omitted = detect on this machine. */
  sshTool?: SshProxyTool | null;
  /** Default: internet only. */
  scope?: EgressProxyScope;
}

export const EGRESS_HTTP_PROXY_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"] as const;
export const EGRESS_ALL_PROXY_KEYS = ["ALL_PROXY", "all_proxy"] as const;
export const EGRESS_NO_PROXY_KEYS = ["NO_PROXY", "no_proxy"] as const;

/**
 * Proxy settings inherited from the host environment that would send a child
 * around the managed proxy (and fail in the sandbox) or to a stale port.
 * Compared case-insensitively.
 */
const INHERITED_PROXY_KEYS = new Set([
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "ftp_proxy",
  "ws_proxy",
  "wss_proxy",
  "npm_config_proxy",
  "npm_config_http_proxy",
  "npm_config_https_proxy",
  "npm_config_noproxy",
  "yarn_http_proxy",
  "yarn_https_proxy",
  "bundle_http_proxy",
  "bundle_https_proxy",
  "pip_proxy",
  "docker_http_proxy",
  "docker_https_proxy",
  "git_ssh_command",
  "node_use_env_proxy",
]);

const NO_PROXY_ENTRY = /^[A-Za-z0-9.*:[\]/_%-]{1,255}$/;
const SAFE_TOOL_PATH = /^\/[A-Za-z0-9_.+-]+(?:\/[A-Za-z0-9_.+-]+)*$/;

/** Validates `NO_PROXY` entries (host, IP, CIDR, `.domain`, `*`); throws on anything that could break the list. */
export function normalizeNoProxy(entries: unknown): string[] {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) throw new TypeError("noProxy must be an array of strings");
  const result: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") throw new TypeError("noProxy entries must be strings");
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (!NO_PROXY_ENTRY.test(trimmed)) throw new RangeError(`invalid NO_PROXY entry ${JSON.stringify(trimmed.slice(0, 64))}`);
    result.push(trimmed);
  }
  return result;
}

/** Throws unless the tool is a known kind at an absolute path made only of safe characters. */
export function assertSafeSshTool(tool: SshProxyTool): void {
  if (!tool || (tool.kind !== "openbsd-nc" && tool.kind !== "ncat")) throw new RangeError("unknown SSH proxy tool kind");
  if (typeof tool.path !== "string" || !SAFE_TOOL_PATH.test(tool.path) || tool.path.split("/").includes("..")) {
    throw new RangeError("SSH proxy tool path must be absolute and contain only [A-Za-z0-9_.+-/]");
  }
}

export function egressProxyEnv(port: number, options: EgressProxyEnvOptions = {}): EgressProxyEnvironment {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new RangeError(`invalid egress proxy port ${port}`);
  const parsedHost = parseIpLiteral(options.host ?? "127.0.0.1");
  if (!parsedHost || parsedHost.zone !== undefined) throw new RangeError("egress proxy host must be an IP literal without a zone");
  const host = formatIpAddress(parsedHost);
  const authority = `${parsedHost.family === 6 ? `[${host}]` : host}:${port}`;
  const httpUrl = `http://${authority}`;
  const socksUrl = `socks5h://${authority}`;
  const env: Record<string, string> = {};
  for (const key of EGRESS_HTTP_PROXY_KEYS) env[key] = httpUrl;
  for (const key of EGRESS_ALL_PROXY_KEYS) env[key] = socksUrl;
  const noProxy = normalizeNoProxy(options.noProxy).join(",");
  for (const key of EGRESS_NO_PROXY_KEYS) env[key] = noProxy;
  // Node >= 24 built-in http/fetch only read *_PROXY when this is set.
  env.NODE_USE_ENV_PROXY = "1";

  const tool = options.sshTool === undefined ? detectSshProxyTool() : options.sshTool;
  let ssh: EgressSshRoute;
  if (tool) {
    assertSafeSshTool(tool);
    const proxyCommand = sshProxyCommand(tool, authority);
    // Two shell layers: git runs GIT_SSH_COMMAND with sh, and ssh runs ProxyCommand with
    // the user's shell. Every value we contribute is quoted for both. `%h`/`%p` are expanded
    // by ssh from the destination the sandboxed command chose; a hostile name can at most run
    // code inside the same sandbox, with the same permissions, so it is not an escalation.
    env.GIT_SSH_COMMAND = `ssh -o ${shellQuote(`ProxyCommand=${proxyCommand}`)}`;
    ssh = { status: "proxied", tool, proxyCommand };
  } else {
    ssh = {
      status: "unavailable",
      reason: options.sshTool === null
        ? "SSH routing disabled by the caller"
        : "no SOCKS5-capable netcat at a fixed system path (/usr/bin, /bin)",
    };
  }
  const scope = options.scope ?? { internet: true, lanTargets: [] };
  const grants: SandboxGrantSummary[] = [];
  if (scope.internet) {
    grants.push({
      kind: "internet",
      label: `公网出站经 Chili 受管代理 ${authority}（HTTP、HTTPS、SOCKS5），只放行公网地址；不读取代理环境变量的程序仍无法联网`,
    });
  }
  for (const target of scope.lanTargets) {
    grants.push({ kind: "lan", label: `仅认代理的客户端（HTTP/HTTPS/SOCKS5）可连接 ${target}；UDP、mDNS 和入站不可用` });
  }
  const sshKind: SandboxGrantSummary["kind"] = scope.internet ? "internet" : "lan";
  grants.push(ssh.status === "proxied"
    ? { kind: sshKind, label: `SSH（含 git over ssh）经 ProxyCommand 走同一代理（${ssh.tool.kind}）` }
    : { kind: sshKind, label: `SSH 未接入代理，git over ssh 无法联网：${ssh.reason}` });
  return { env, ssh, grants };
}

/** Base env minus inherited proxy settings, plus the grant's proxy variables. */
export function applyEgressProxyEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  egress: Pick<EgressProxyEnvironment, "env">,
): Record<string, string> {
  return { ...stripInheritedProxyEnv(baseEnv), ...egress.env };
}

/** Removes inherited proxy settings; use it for launches without an internet grant too. */
export function stripInheritedProxyEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || INHERITED_PROXY_KEYS.has(key.toLowerCase())) continue;
    result[key] = value;
  }
  return result;
}

/** POSIX single-quote unless the value is made only of characters every shell leaves alone. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:=@+,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

function sshProxyCommand(tool: SshProxyTool, authority: string): string {
  const argv = tool.kind === "openbsd-nc"
    ? [tool.path, "-X", "5", "-x", authority]
    : [tool.path, "--proxy-type", "socks5", "--proxy", authority, "--proxy-dns", "remote"];
  return `${argv.map(shellQuote).join(" ")} %h %p`;
}

export interface DetectSshProxyToolOptions {
  platform?: NodeJS.Platform;
  /**
   * True for an executable regular file that only root can change: the file and
   * the directories leading to it are root-owned and not group/world-writable.
   */
  isTrustedExecutable?: (path: string) => boolean;
  /** Resolves symlinks (Debian alternatives point `nc` at `nc.openbsd`). */
  realpath?: (path: string) => string;
  /** `nc -h` output; only ever called for a trusted file at a fixed system path. */
  helpText?: (path: string) => string;
}

/** The only places searched. PATH is never consulted, so a workspace `nc` cannot be picked or run. */
export const SSH_TOOL_SYSTEM_DIRS = ["/usr/bin", "/bin"] as const;

let cachedDetection: { platform: NodeJS.Platform; tool: SshProxyTool | null } | undefined;

/**
 * Finds a netcat that can speak SOCKS5 for SSH `ProxyCommand`, without using PATH.
 * macOS: `/usr/bin/nc` (OpenBSD-derived). Linux, in `/usr/bin` then `/bin`:
 * `nc.openbsd`, then `ncat`, then `nc` whose symlink target is `nc.openbsd`/`ncat`,
 * then a plain trusted `nc` whose help text shows OpenBSD's `-X proxy_protocol`.
 * Windows: none (no fixed system path); the Windows backend decides separately.
 */
export function detectSshProxyTool(options: DetectSshProxyToolOptions = {}): SshProxyTool | null {
  const platform = options.platform ?? process.platform;
  const cacheable = Object.keys(options).length === 0;
  if (cacheable && cachedDetection?.platform === platform) return cachedDetection.tool;
  const isTrusted = options.isTrustedExecutable ?? isRootOwnedExecutable;
  const resolve = options.realpath ?? defaultRealpath;
  const helpText = options.helpText ?? defaultHelpText;
  const tool = detect(platform, isTrusted, resolve, helpText);
  if (cacheable) cachedDetection = { platform, tool };
  return tool;
}

function detect(
  platform: NodeJS.Platform,
  isTrusted: (path: string) => boolean,
  resolve: (path: string) => string,
  helpText: (path: string) => string,
): SshProxyTool | null {
  const safe = (path: string) => SAFE_TOOL_PATH.test(path) && isTrusted(path);
  if (platform === "darwin") return safe("/usr/bin/nc") ? { kind: "openbsd-nc", path: "/usr/bin/nc" } : null;
  if (platform === "win32") return null;
  const inSystemDirs = (name: string) => SSH_TOOL_SYSTEM_DIRS.map((dir) => posix.join(dir, name)).find(safe);
  const openbsd = inSystemDirs("nc.openbsd");
  if (openbsd) return { kind: "openbsd-nc", path: openbsd };
  const ncat = inSystemDirs("ncat");
  if (ncat) return { kind: "ncat", path: ncat };
  const nc = inSystemDirs("nc");
  if (!nc) return null;
  const target = resolve(nc);
  const flavour = posix.basename(target);
  if (flavour === "nc.openbsd") return { kind: "openbsd-nc", path: nc };
  if (flavour === "ncat") return { kind: "ncat", path: nc };
  if (flavour !== "nc") return null; // busybox, nc.traditional, netcat (GNU) ...
  // A real file named nc (e.g. Arch openbsd-netcat): only now may it run, and only from a fixed, root-owned path.
  return /-X proxy_protocol|-X proxy_version/.test(helpText(nc)) ? { kind: "openbsd-nc", path: nc } : null;
}

/**
 * True for an executable regular file that only root can change: the file, its
 * real location, and every directory above both are root-owned and not
 * group/world-writable.
 */
export function isRootOwnedExecutable(path: string): boolean {
  try {
    const real = realpathSync(path);
    const stat = statSync(real);
    if (!stat.isFile() || (stat.mode & 0o111) === 0 || !rootOnly(stat)) return false;
    for (const start of new Set([posix.dirname(path), posix.dirname(real)])) {
      for (let dir = start; ; dir = posix.dirname(dir)) {
        if (!rootOnly(statSync(dir))) return false;
        if (dir === "/") break;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function rootOnly(stat: { uid: number; mode: number }): boolean {
  return stat.uid === 0 && (stat.mode & 0o022) === 0;
}

function defaultRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function defaultHelpText(path: string): string {
  try {
    const result = spawnSync(path, ["-h"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    return `${result.stdout ?? ""}${result.stderr ?? ""}`;
  } catch {
    return "";
  }
}
