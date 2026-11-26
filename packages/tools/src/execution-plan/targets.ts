import { isIP } from "node:net";
import { posix } from "node:path";
import {
  EMPTY_PERMISSION_TARGETS,
  type BashSandboxRequest,
  type PermissionTargets,
  type SandboxGrantSummary,
  type SandboxNetworkTarget,
  type SandboxWriteTarget,
} from "../sandbox/contract.js";

export type TargetParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

const MAX_NETWORK_TARGETS = 16;
const MAX_WRITE_TARGETS = 32;
const MAX_TEXT = 4_096;
const MAX_DOMAINS = 16;

export interface BashPermissionRequest {
  sandbox: BashSandboxRequest;
  justification?: string;
  targets: PermissionTargets;
}

/** Validates the Bash permission parameters as one unit (design §3.1 table). */
export function parseBashPermissionRequest(input: Record<string, unknown>): TargetParseResult<BashPermissionRequest> {
  const rawSandbox = input.sandbox_permissions;
  if (rawSandbox !== undefined && rawSandbox !== "use_default" && rawSandbox !== "require_escalated") {
    return { ok: false, message: "sandbox_permissions must be \"use_default\" or \"require_escalated\"" };
  }
  const sandbox: BashSandboxRequest = rawSandbox ?? "use_default";
  const rawJustification = input.justification;
  if (rawJustification !== undefined && typeof rawJustification !== "string") {
    return { ok: false, message: "justification must be a string" };
  }
  if (typeof rawJustification === "string" && (rawJustification.length > MAX_TEXT || rawJustification.includes("\0"))) {
    return { ok: false, message: `justification must be at most ${MAX_TEXT} characters without NUL` };
  }
  const justification = rawJustification?.trim() ? rawJustification : undefined;
  const targets = parsePermissionTargets(input.permission_targets);
  if (!targets.ok) return targets;
  const requested = targets.value.network.length + targets.value.write.length;
  if (sandbox === "use_default") {
    if (justification !== undefined) {
      return { ok: false, message: "justification is only valid with sandbox_permissions=\"require_escalated\"" };
    }
    if (requested > 0) {
      return { ok: false, message: "permission_targets require sandbox_permissions=\"require_escalated\"" };
    }
    return { ok: true, value: { sandbox, targets: EMPTY_PERMISSION_TARGETS } };
  }
  if (justification === undefined) {
    return { ok: false, message: "sandbox_permissions=\"require_escalated\" requires a non-empty justification" };
  }
  if (requested === 0) {
    return { ok: false, message: "sandbox_permissions=\"require_escalated\" requires at least one permission_targets entry (network or write)" };
  }
  return { ok: true, value: { sandbox, justification, targets: targets.value } };
}

export function parsePermissionTargets(value: unknown): TargetParseResult<PermissionTargets> {
  if (value === undefined || value === null) return { ok: true, value: EMPTY_PERMISSION_TARGETS };
  if (!isPlainRecord(value)) return { ok: false, message: "permission_targets must be an object with network and write arrays" };
  const unknown = Object.keys(value).filter((key) => key !== "network" && key !== "write");
  if (unknown.length) return { ok: false, message: `permission_targets.${unknown[0]} is not supported` };
  const rawNetwork = value.network ?? [];
  const rawWrite = value.write ?? [];
  if (!Array.isArray(rawNetwork)) return { ok: false, message: "permission_targets.network must be an array" };
  if (!Array.isArray(rawWrite)) return { ok: false, message: "permission_targets.write must be an array" };
  if (rawNetwork.length > MAX_NETWORK_TARGETS) return { ok: false, message: `permission_targets.network accepts at most ${MAX_NETWORK_TARGETS} targets` };
  if (rawWrite.length > MAX_WRITE_TARGETS) return { ok: false, message: `permission_targets.write accepts at most ${MAX_WRITE_TARGETS} targets` };
  const network: SandboxNetworkTarget[] = [];
  for (const [index, item] of rawNetwork.entries()) {
    const parsed = parseNetworkTarget(item, `permission_targets.network[${index}]`);
    if (!parsed.ok) return parsed;
    network.push(parsed.value);
  }
  const write: SandboxWriteTarget[] = [];
  for (const [index, item] of rawWrite.entries()) {
    const parsed = parseWriteTarget(item, `permission_targets.write[${index}]`);
    if (!parsed.ok) return parsed;
    write.push(parsed.value);
  }
  return normalizePermissionTargets({ network, write });
}

/** Sorted, de-duplicated and frozen; rejects contradictions that cannot be granted safely. */
export function normalizePermissionTargets(targets: PermissionTargets): TargetParseResult<PermissionTargets> {
  const network = new Map<string, SandboxNetworkTarget>();
  const internet = targets.network.filter((target): target is Extract<SandboxNetworkTarget, { kind: "internet" }> => target.kind === "internet");
  for (const target of targets.network) if (target.kind !== "internet") network.set(networkTargetKey(target), target);
  if (internet.length) {
    // One public-internet grant; every stated purpose and domain is kept for the card.
    const purpose = [...new Set(internet.map((target) => target.purpose).filter((text): text is string => !!text))].join("; ");
    const domains = [...new Set(internet.flatMap((target) => target.domains ?? []))].sort();
    network.set("internet", { kind: "internet", ...(purpose ? { purpose } : {}), ...(domains.length ? { domains } : {}) });
  }
  const write = new Map<string, SandboxWriteTarget>();
  for (const target of targets.write) {
    const existing = write.get(target.path);
    if (existing && existing.kind !== target.kind) {
      return { ok: false, message: `permission_targets.write lists ${target.path} as both a file and a tree` };
    }
    write.set(target.path, target);
  }
  const sortedNetwork = [...network.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, target]) => Object.freeze({ ...target,
    ...(target.kind === "internet" && target.domains ? { domains: Object.freeze([...target.domains]) } : {}) }) as SandboxNetworkTarget);
  const sortedWrite = [...write.values()].sort((left, right) => left.path.localeCompare(right.path)).map((target) => Object.freeze({ ...target }));
  return { ok: true, value: Object.freeze({ network: Object.freeze(sortedNetwork), write: Object.freeze(sortedWrite) }) };
}

export function isEmptyPermissionTargets(targets: PermissionTargets): boolean {
  return targets.network.length === 0 && targets.write.length === 0;
}

/** Stable identity used for delegation caps, action keys and de-duplication. */
export function networkTargetKey(target: SandboxNetworkTarget): string {
  switch (target.kind) {
    case "loopback": return `loopback:${target.protocol}:${target.port}:${target.operation}`;
    case "lan": return `lan:${target.address}:${target.protocol}:${target.port}:${target.operation}`;
    case "unix_socket": return `unix_socket:${target.path}`;
    case "internet": return "internet";
  }
}

/** User-facing statements of exactly what an approval opens (design §5 card text). */
/** Decisions §8: what a listen grant means on macOS, shown verbatim on cards and to the review model. */
export function listenGrantLabel(port: number, backend?: string): string {
  // Linux confines the listener to the sandbox's own loopback; Seatbelt can scope a listener to a port only.
  return backend === "linux-bwrap"
    ? `启动开发服务器并监听 ${port} 端口（仅本机回环）`
    : `启动开发服务器并监听 ${port} 端口；如果服务绑定所有网卡，局域网设备也可能访问`;
}

export function permissionGrantSummaries(targets: PermissionTargets, options: { backend?: string } = {}): SandboxGrantSummary[] {
  const grants: SandboxGrantSummary[] = [];
  for (const target of targets.network) {
    switch (target.kind) {
      case "loopback":
        grants.push({ kind: "loopback", label: target.operation === "connect"
          ? `允许此命令及其子进程连接 localhost:${target.port}/${target.protocol.toUpperCase()}`
          : listenGrantLabel(target.port, options.backend) });
        break;
      case "unix_socket":
        grants.push({ kind: "unix_socket", label: `允许此命令及其子进程连接 Unix socket ${target.path}` });
        break;
      case "lan":
        grants.push({ kind: "lan", label: `允许此命令及其子进程经 Chili 代理${target.operation === "connect" ? "连接" : "监听"}局域网 ${target.address}:${target.port}/${target.protocol.toUpperCase()}（仅认代理的 TCP 客户端）` });
        break;
      case "internet":
        grants.push({ kind: "internet", label: "此命令及其子进程可访问任意公网地址（经 Chili 代理，包含依赖脚本）。"
          + (target.domains?.length ? `填写的域名（${target.domains.join(", ")}）仅说明用途。` : "填写的域名仅说明用途。")
          + "进程可以读取当前用户可读的所有文件，包括凭据。本机服务和局域网仍受限。"
          + "不认代理的客户端（直接建立 socket 的程序）仍然连不出去。" });
        break;
    }
  }
  for (const target of targets.write) {
    grants.push({ kind: "write", label: target.kind === "tree" ? `允许写入目录 ${target.path} 及其全部内容` : `允许写入文件 ${target.path}` });
  }
  return grants;
}

/** Short labels for process lists ("可连接 localhost:3000"); cards use `permissionGrantSummaries`. */
export function shortGrantLabels(targets: PermissionTargets): string[] {
  const labels = targets.network.map((target) => {
    switch (target.kind) {
      case "loopback": return `${target.operation === "connect" ? "可连接" : "可监听"} localhost:${target.port}${target.protocol === "udp" ? "/UDP" : ""}`;
      case "unix_socket": return `可连接 ${target.path}`;
      case "lan": return `经代理${target.operation === "connect" ? "连接" : "监听"} ${target.address}:${target.port}`;
      case "internet": return "可访问公网（经代理）";
    }
  });
  for (const target of targets.write) labels.push(`可写 ${target.path}${target.kind === "tree" ? "/" : ""}`);
  return labels;
}

function parseNetworkTarget(value: unknown, label: string): TargetParseResult<SandboxNetworkTarget> {
  if (!isPlainRecord(value)) return { ok: false, message: `${label} must be an object` };
  switch (value.kind) {
    case "loopback": {
      const fields = onlyFields(value, ["kind", "protocol", "port", "operation"], label);
      if (!fields.ok) return fields;
      const common = parsePortTarget(value, label);
      if (!common.ok) return common;
      return { ok: true, value: { kind: "loopback", ...common.value } };
    }
    case "lan": {
      const fields = onlyFields(value, ["kind", "address", "protocol", "port", "operation"], label);
      if (!fields.ok) return fields;
      if (typeof value.address !== "string") return { ok: false, message: `${label}.address must be an IP address` };
      const address = classifyLanAddress(value.address);
      if (!address.ok) return { ok: false, message: `${label}.address ${address.message}` };
      const common = parsePortTarget(value, label);
      if (!common.ok) return common;
      return { ok: true, value: { kind: "lan", address: address.value, ...common.value } };
    }
    case "unix_socket": {
      const fields = onlyFields(value, ["kind", "path"], label);
      if (!fields.ok) return fields;
      const path = parseAbsolutePath(value.path, `${label}.path`);
      if (!path.ok) return path;
      return { ok: true, value: { kind: "unix_socket", path: path.value } };
    }
    case "internet": {
      const fields = onlyFields(value, ["kind", "purpose", "domains"], label);
      if (!fields.ok) return fields;
      if (value.purpose !== undefined && (typeof value.purpose !== "string" || value.purpose.length > MAX_TEXT)) {
        return { ok: false, message: `${label}.purpose must be a string of at most ${MAX_TEXT} characters` };
      }
      if (value.domains !== undefined && (!Array.isArray(value.domains) || value.domains.length > MAX_DOMAINS
        || value.domains.some((domain) => typeof domain !== "string" || !/^[A-Za-z0-9*.-]{1,253}$/.test(domain)))) {
        return { ok: false, message: `${label}.domains must list at most ${MAX_DOMAINS} host names (display only)` };
      }
      const purpose = typeof value.purpose === "string" && value.purpose.trim() ? value.purpose.trim() : undefined;
      const domains = Array.isArray(value.domains) ? [...new Set((value.domains as string[]).map((domain) => domain.toLowerCase()))].sort() : [];
      return { ok: true, value: { kind: "internet", ...(purpose ? { purpose } : {}), ...(domains.length ? { domains } : {}) } };
    }
    default:
      return { ok: false, message: `${label}.kind must be loopback, unix_socket, lan or internet` };
  }
}

function parsePortTarget(value: Record<string, unknown>, label: string): TargetParseResult<{ protocol: "tcp" | "udp"; port: number; operation: "connect" | "listen" }> {
  const protocol = value.protocol ?? "tcp";
  if (protocol !== "tcp" && protocol !== "udp") return { ok: false, message: `${label}.protocol must be tcp or udp` };
  if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65_535) {
    return { ok: false, message: `${label}.port must be an integer from 1 to 65535` };
  }
  if (value.operation !== "connect" && value.operation !== "listen") {
    return { ok: false, message: `${label}.operation must be connect or listen` };
  }
  return { ok: true, value: { protocol, port: value.port, operation: value.operation } };
}

function parseWriteTarget(value: unknown, label: string): TargetParseResult<SandboxWriteTarget> {
  if (!isPlainRecord(value)) return { ok: false, message: `${label} must be an object` };
  const fields = onlyFields(value, ["path", "kind"], label);
  if (!fields.ok) return fields;
  if (value.kind !== "file" && value.kind !== "tree") return { ok: false, message: `${label}.kind must be file or tree` };
  const path = parseAbsolutePath(value.path, `${label}.path`);
  if (!path.ok) return path;
  if (path.value === "/") return { ok: false, message: `${label}.path cannot be the filesystem root` };
  return { ok: true, value: { path: path.value, kind: value.kind } };
}

function parseAbsolutePath(value: unknown, label: string): TargetParseResult<string> {
  if (typeof value !== "string" || !value) return { ok: false, message: `${label} must be a non-empty absolute path` };
  if (value.length > MAX_TEXT || /[\0\r\n]/.test(value)) return { ok: false, message: `${label} contains unsupported characters` };
  if (!value.startsWith("/")) return { ok: false, message: `${label} must be an absolute path` };
  if (/[*?[\]{}]/.test(value)) return { ok: false, message: `${label} must name one concrete path, not a pattern` };
  const normalized = posix.normalize(value);
  const trimmed = normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  return { ok: true, value: trimmed };
}

/** Private, unique-local and link-local addresses only; loopback and public addresses have their own kinds. */
export function classifyLanAddress(raw: string): TargetParseResult<string> {
  let address = raw.trim().toLowerCase();
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (mapped?.[1]) address = mapped[1];
  const family = isIP(address);
  if (family === 4) {
    const octets = address.split(".").map(Number);
    const [a = 0, b = 0] = octets;
    if (a === 127) return { ok: false, message: "is a loopback address; use kind loopback" };
    if (a === 0 || a >= 224) return { ok: false, message: "is not a unicast private address" };
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) {
      return { ok: true, value: octets.join(".") };
    }
    if (a === 100 && b >= 64 && b <= 127) return { ok: false, message: "is a carrier-grade NAT address, not a LAN target" };
    return { ok: false, message: "is a public address; request kind internet instead" };
  }
  if (family === 6) {
    if (address === "::1") return { ok: false, message: "is a loopback address; use kind loopback" };
    if (address === "::" || address.startsWith("ff")) return { ok: false, message: "is not a unicast private address" };
    if (/^f[cd][0-9a-f]{0,2}:/.test(address) || /^fe[89ab][0-9a-f]?:/.test(address)) return { ok: true, value: address };
    return { ok: false, message: "is a public address; request kind internet instead" };
  }
  return { ok: false, message: "must be a literal IPv4 or IPv6 address" };
}

function onlyFields(value: Record<string, unknown>, fields: readonly string[], label: string): TargetParseResult<true> {
  const extra = Object.keys(value).find((key) => !fields.includes(key));
  return extra === undefined ? { ok: true, value: true } : { ok: false, message: `${label}.${extra} is not supported` };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
