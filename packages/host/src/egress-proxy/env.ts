import { spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { basename, posix } from "node:path";
import type { SandboxGrantSummary } from "@chili/tools";

/**
 * Child-process environment for a public-internet grant (design §5.1).
 *
 * HTTP(S) clients get `http://127.0.0.1:<port>`; SOCKS-aware clients get
 * `socks5h://` so the proxy, not the sandboxed child, resolves names. SSH is
 * routed with `GIT_SSH_COMMAND` + `ProxyCommand` through a SOCKS5-capable
 * netcat when one is installed.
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

export interface EgressProxyEnvOptions {
  /** Proxy host as seen from inside the sandbox. Default `127.0.0.1`. */
  host?: string;
  /**
   * Entries for `NO_PROXY`. Default empty: every proxy-aware request goes through
   * the proxy. Pass the separately approved loopback/LAN targets here so those
   * clients connect directly (the proxy itself never forwards to them).
   */
  noProxy?: readonly string[];
  /** SSH ProxyCommand tool; `null` disables SSH routing; omitted = detect for this machine. */
  sshTool?: SshProxyTool | null;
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

export function egressProxyEnv(port: number, options: EgressProxyEnvOptions = {}): EgressProxyEnvironment {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new RangeError(`invalid egress proxy port ${port}`);
  const host = options.host ?? "127.0.0.1";
  const authority = `${host.includes(":") ? `[${host}]` : host}:${port}`;
  const httpUrl = `http://${authority}`;
  const socksUrl = `socks5h://${authority}`;
  const env: Record<string, string> = {};
  for (const key of EGRESS_HTTP_PROXY_KEYS) env[key] = httpUrl;
  for (const key of EGRESS_ALL_PROXY_KEYS) env[key] = socksUrl;
  const noProxy = (options.noProxy ?? []).map((entry) => entry.trim()).filter(Boolean).join(",");
  for (const key of EGRESS_NO_PROXY_KEYS) env[key] = noProxy;
  // Node >= 24 built-in http/fetch only read *_PROXY when this is set.
  env.NODE_USE_ENV_PROXY = "1";

  const tool = options.sshTool === undefined ? detectSshProxyTool() : options.sshTool;
  let ssh: EgressSshRoute;
  if (tool) {
    const proxyCommand = sshProxyCommand(tool, authority);
    env.GIT_SSH_COMMAND = `ssh -o ProxyCommand='${proxyCommand}'`;
    ssh = { status: "proxied", tool, proxyCommand };
  } else {
    ssh = {
      status: "unavailable",
      reason: options.sshTool === null
        ? "SSH routing disabled by the caller"
        : "no SOCKS5-capable netcat found (OpenBSD nc, nc.openbsd, or ncat)",
    };
  }
  const grants: SandboxGrantSummary[] = [{
    kind: "internet",
    label: `公网出站经 Chili 受管代理 ${authority}（HTTP、HTTPS、SOCKS5），只放行公网地址；不读取代理环境变量的程序仍无法联网`,
  }];
  grants.push(ssh.status === "proxied"
    ? { kind: "internet", label: `SSH（含 git over ssh）经 ProxyCommand 走同一代理（${ssh.tool.kind}）` }
    : { kind: "internet", label: `SSH 未接入代理，git over ssh 无法联网：${ssh.reason}` });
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

function sshProxyCommand(tool: SshProxyTool, authority: string): string {
  return tool.kind === "openbsd-nc"
    ? `${tool.path} -X 5 -x ${authority} %h %p`
    : `${tool.path} --proxy-type socks5 --proxy ${authority} --proxy-dns remote %h %p`;
}

export interface DetectSshProxyToolOptions {
  platform?: NodeJS.Platform;
  /** PATH to search; default `process.env.PATH`. */
  pathEnv?: string;
  /** Returns true for an executable file. */
  isExecutable?: (path: string) => boolean;
  /** Resolves symlinks (Debian alternatives point `nc` at `nc.openbsd`). */
  realpath?: (path: string) => string;
  /** Returns `nc -h` output; used to recognize OpenBSD netcat installed as plain `nc`. */
  helpText?: (path: string) => string;
}

let cachedDetection: { key: string; tool: SshProxyTool | null } | undefined;

/**
 * Finds a netcat that can speak SOCKS5 for SSH `ProxyCommand`.
 * macOS: `/usr/bin/nc` (OpenBSD-derived). Linux: `nc.openbsd`, then `ncat`,
 * then a plain `nc` that is OpenBSD netcat. Windows: `ncat`. Returns null when none fits.
 */
export function detectSshProxyTool(options: DetectSshProxyToolOptions = {}): SshProxyTool | null {
  const platform = options.platform ?? process.platform;
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  // Only the real machine's answer is cached (tests inject their own view).
  const cacheable = Object.keys(options).length === 0;
  const key = `${platform}\0${pathEnv}`;
  if (cacheable && cachedDetection?.key === key) return cachedDetection.tool;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const resolve = options.realpath ?? defaultRealpath;
  const helpText = options.helpText ?? defaultHelpText;
  const dirs = pathEnv.split(platform === "win32" ? ";" : ":").filter(Boolean);
  const find = (name: string): string | undefined => {
    for (const dir of dirs) {
      for (const candidate of platform === "win32" ? [`${name}.exe`, name] : [name]) {
        const path = platform === "win32" ? `${dir.replace(/[\\/]+$/, "")}\\${candidate}` : posix.join(dir, candidate);
        if (isExecutable(path)) return path;
      }
    }
    return undefined;
  };
  let tool: SshProxyTool | null = null;
  if (platform === "darwin") {
    const nc = isExecutable("/usr/bin/nc") ? "/usr/bin/nc" : find("nc");
    if (nc) tool = { kind: "openbsd-nc", path: commandPath(nc, "nc") };
  } else if (platform === "win32") {
    const ncat = find("ncat");
    if (ncat) tool = { kind: "ncat", path: commandPath(ncat, "ncat") };
  } else {
    const openbsd = find("nc.openbsd");
    const ncat = find("ncat");
    const nc = find("nc");
    if (openbsd) tool = { kind: "openbsd-nc", path: commandPath(openbsd, "nc.openbsd") };
    else if (ncat) tool = { kind: "ncat", path: commandPath(ncat, "ncat") };
    else if (nc && (basename(resolve(nc)) === "nc.openbsd" || /-X proxy_protocol|-X proxy_version/.test(helpText(nc)))) {
      tool = { kind: "openbsd-nc", path: commandPath(nc, "nc") };
    }
  }
  if (cacheable) cachedDetection = { key, tool };
  return tool;
}

/** The single-quoted ProxyCommand cannot carry quotes or spaces; fall back to the PATH name. */
function commandPath(path: string, name: string): string {
  return /^[A-Za-z0-9_./:\\-]+$/.test(path) ? path : name;
}

function defaultIsExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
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
    const result = spawnSync(path, ["-h"], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "pipe"] });
    return `${result.stdout ?? ""}${result.stderr ?? ""}`;
  } catch {
    return "";
  }
}
