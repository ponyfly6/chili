import { posix } from "node:path";
import type { BashDenial, PermissionTargets } from "../sandbox/contract.js";

/**
 * Heuristic diagnosis of a sandboxed command failure (design §6.1, after
 * `Codex/sandboxing/src/denial.rs`). Program output is untrusted: the result is
 * only a hint for the model to re-request explicitly. It never grants anything
 * and never triggers an automatic retry.
 */
export interface SandboxDenialInput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Increments the backend actually applied to this launch. */
  granted: PermissionTargets;
  /**
   * The approved command text (trusted, unlike program output). Silent network
   * clients such as `nc` print nothing, so loopback targets in the command are
   * also used as hints.
   */
  command?: string;
  /** Working directory of the command; resolves relative paths in program output (e.g. `.git/config`). */
  cwd?: string;
}

const NETWORK_COMMAND = /\b(?:curl|wget|nc|ncat|netcat|telnet|ssh|scp|sftp|rsync|ftp|http|https|psql|mysql|redis-cli|mongosh)\b|\bgit\s+(?:push|pull|fetch|clone|ls-remote)\b|\b(?:npm|pnpm|yarn|bun|pip|pip3|cargo|go)\s+(?:install|add|i|get|fetch|update|publish)\b/;

const KEYWORDS = [
  "operation not permitted",
  "permission denied",
  "read-only file system",
  "sandbox",
  "failed to write file",
  "couldn't connect to server",
  "could not connect",
  "connection refused",
  "network is unreachable",
  "could not resolve host",
  "nodename nor servname",
  "temporary failure in name resolution",
  "getaddrinfo",
] as const;
const MAX_SCAN_BYTES = 64_000;
const MAX_HINT_CHARS = 1_200;

export function diagnoseSandboxDenial(input: SandboxDenialInput): BashDenial | undefined {
  if (input.exitCode === 0) return undefined;
  // Quick rejects: usage errors and missing commands are not sandbox denials.
  if (input.exitCode === 2 || input.exitCode === 126 || input.exitCode === 127) {
    if (!/operation not permitted|sandbox/i.test(tail(input.stderr))) return undefined;
  }
  const text = `${tail(input.stderr)}\n${tail(input.stdout)}`;
  const lower = text.toLowerCase();
  const command = input.command ?? "";
  const networkCommand = NETWORK_COMMAND.test(command) || /(?:localhost|127\.0\.0\.1|\[?::1\]?)[:\s]\d{1,5}\b/.test(command);
  if (!KEYWORDS.some((keyword) => lower.includes(keyword)) && !networkCommand) return undefined;

  const suggestions: string[] = [];
  const grantedPorts = new Set(input.granted.network.flatMap((target) => target.kind === "loopback" ? [target.port] : []));
  const ports = new Set<number>();
  for (const [pattern, source] of [
    [/(?:localhost|127\.0\.0\.1|\[?::1\]?)(?::|\s+port\s+)(\d{1,5})/gi, text],
    [/\bport\s+(\d{1,5})\b/gi, text],
    [/(?:localhost|127\.0\.0\.1|\[?::1\]?)(?::|\s+)(\d{1,5})\b/gi, command],
  ] as const) {
    for (const match of source.matchAll(pattern)) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65_535 && !grantedPorts.has(port)) ports.add(port);
    }
  }
  for (const port of [...ports].slice(0, 4)) {
    suggestions.push(`network {kind:"loopback",protocol:"tcp",port:${port},operation:"connect"}`);
  }
  if (/could not resolve host|nodename nor servname|name resolution|getaddrinfo|network is unreachable/i.test(text)
    && !input.granted.network.some((target) => target.kind === "internet")) {
    suggestions.push(`network {kind:"internet",purpose:"…",domains:["…"]}`);
  }
  const paths = new Set<string>();
  // A path token starts at a word boundary: `/abs/path`, `./rel`, or `dir/file` (resolved against cwd).
  for (const match of text.matchAll(/(?:^|[\s'"`(])((?:\/|\.{1,2}\/|[\w.-]+\/)[^\s:'"`]*)[^\n]{0,40}?(?:operation not permitted|permission denied|read-only file system)/gim)) {
    const token = match[1];
    if (!token) continue;
    const path = posix.isAbsolute(token) ? posix.normalize(token) : input.cwd ? posix.resolve(input.cwd, token) : undefined;
    if (path && !path.startsWith("/dev/")) paths.add(path);
  }
  for (const path of [...paths].slice(0, 4)) suggestions.push(`write {path:${JSON.stringify(path)},kind:"file"}`);

  const hint = [
    "Suspected sandbox denial (heuristic from program output, not a verified backend report).",
    "Nothing was retried. Check which steps already completed before running anything again.",
    suggestions.length
      ? `If the task really needs it, re-run with sandbox_permissions="require_escalated", a justification, and permission_targets such as: ${suggestions.join("; ")}.`
      : "If the task really needs access beyond the sandbox, re-run with sandbox_permissions=\"require_escalated\", a justification, and explicit permission_targets.",
  ].join(" ");
  return { kind: "suspected_sandbox", hint: hint.slice(0, MAX_HINT_CHARS) };
}

function tail(text: string): string {
  return text.length > MAX_SCAN_BYTES ? text.slice(-MAX_SCAN_BYTES) : text;
}
