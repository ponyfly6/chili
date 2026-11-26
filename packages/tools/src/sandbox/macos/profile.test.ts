import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import type { SandboxPolicy } from "../contract.js";
import { normalizePolicy } from "./backend.js";
import { compileSeatbeltProfile, type SeatbeltProfileInput } from "./profile.js";
import { reaperArguments } from "./reaper.js";

const onMacOs = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function root(): string {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-sb-profile-")));
  roots.push(path);
  return path;
}

const empty: SeatbeltProfileInput = {
  writeRoots: [], denyRead: [], protectedExisting: [], protectedAbsent: [], protectedAncestors: [],
  network: { tcpConnect: [], tcpListen: [], unixSockets: [] },
};

function compiles(input: SeatbeltProfileInput): void {
  if (!onMacOs) return;
  const { profile, parameters } = compileSeatbeltProfile(input);
  const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, ...parameters.map(([k, v]) => `-D${k}=${v}`), "/usr/bin/true"], { encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

test("offline profile: deny default, whole-disk read, no network rule at all, mutating fcntls denied", () => {
  const { profile, grants } = compileSeatbeltProfile(empty);
  expect(profile).toContain("(deny default)");
  expect(profile).toContain("(allow file-read*)");
  expect(profile).not.toMatch(/\(allow network/u);
  expect(profile).toContain("(deny system-fcntl (fcntl-command 64 80 110))");
  expect(profile.trimEnd().endsWith("(deny system-fcntl (fcntl-command 64 80 110))")).toBe(true);
  expect(grants).toEqual([]);
  compiles(empty);
});

test("network grants are exact: TCP port rules, socket path-literal (never a directory subpath), proxy port only", () => {
  const input: SeatbeltProfileInput = { ...empty, network: { tcpConnect: [3000], tcpListen: [], unixSockets: ["/private/tmp/x/agent.sock"], egressProxyPort: 4100 } };
  const { profile, parameters, grants } = compileSeatbeltProfile(input);
  expect(profile).toContain('(allow network-outbound (remote tcp "localhost:3000"))');
  expect(profile).toContain('(allow network-outbound (remote tcp "localhost:4100"))');
  expect(profile).toMatch(/\(remote unix-socket \(path-literal \(param "UNIX_SOCKET_\d+"\)\)\)/u);
  expect(profile).not.toMatch(/unix-socket \(subpath/u);
  expect(profile).not.toMatch(/network-inbound|network-bind|\(allow network-outbound\)|\(allow network\*/u);
  expect(parameters.map(([, value]) => value)).toContain("/private/tmp/x/agent.sock");
  expect(grants.map((grant) => grant.kind)).toEqual(["loopback", "unix_socket", "internet"]);
  compiles(input);
});

test("session loopback opens local TCP except Chili's ports, keeps IP and Unix sockets closed, and later grants still win", () => {
  const input: SeatbeltProfileInput = { ...empty, network: { tcpConnect: [3000], tcpListen: [], unixSockets: ["/private/tmp/x/agent.sock"],
    sessionLoopbackConnect: { excludePorts: [4777, 47600] }, egressProxyPort: 47600 } };
  const { profile, grants } = compileSeatbeltProfile(input);
  const lines = profile.split("\n").filter((line) => line.includes("network-outbound"));
  // Order matters (measured on macOS): unfiltered allow, IP and socket denies, local TCP, Chili's ports, then grants.
  expect(lines.slice(0, 7)).toEqual([
    "(allow network-outbound)",
    '(deny network-outbound (remote ip "*:*"))',
    "(deny network-outbound (remote unix-socket))",
    // Kernel controls (AF_SYSTEM) are the other outbound kind the unfiltered allow would admit.
    '(deny network-outbound (control-name-prefix ""))',
    '(allow network-outbound (remote tcp "localhost:*"))',
    '(deny network-outbound (remote tcp "localhost:4777"))',
    '(deny network-outbound (remote tcp "localhost:47600"))',
  ]);
  // This launch's own proxy port, its single-port grant and its socket come after and stay reachable.
  expect(lines.indexOf('(allow network-outbound (remote tcp "localhost:47600"))')).toBeGreaterThan(6);
  expect(lines.findIndex((line) => line.includes("unix-socket (path-literal"))).toBeGreaterThan(6);
  const label = String(grants[0]?.label);
  expect(grants[0]).toMatchObject({ kind: "loopback", label: expect.stringContaining("会话回环") });
  // decisions.md §8: the switch covers connections only; listening is a separate per-command request.
  expect(label).toContain("只放行连接本机服务；启动监听需另行申请");
  expect(label).not.toContain("暂不包含");
  compiles(input);
});

test("a LAN-only proxy lease is labelled as LAN, never as public internet", () => {
  const lan = compileSeatbeltProfile({ ...empty, network: { tcpConnect: [], tcpListen: [], unixSockets: [], egressProxyPort: 4100,
    egressMode: "lan", egressLanTargets: ["192.168.1.5:8080"] } });
  expect(lan.grants).toEqual([{ kind: "lan", label: expect.stringContaining("192.168.1.5:8080") }]);
  expect(lan.grants[0]!.label).not.toContain("任意公网");
  const internet = compileSeatbeltProfile({ ...empty, network: { tcpConnect: [], tcpListen: [], unixSockets: [], egressProxyPort: 4100 } });
  expect(internet.grants).toEqual([{ kind: "internet", label: expect.stringContaining("任意公网") }]);
});

test("writes: roots, private temp, protected objects, absent objects, grant-root link isolation and anchors", () => {
  const input: SeatbeltProfileInput = {
    ...empty,
    writeRoots: [{ path: "/w/ws", kind: "tree", origin: "workspace" }, { path: "/w/extra.txt", kind: "file", origin: "grant" }, { path: "/w/granted", kind: "tree", origin: "grant" }],
    privateTmp: "/w/tmp",
    denyRead: ["/w/ws/secret"],
    protectedExisting: [{ path: "/w/ws/.git/config", kind: "file" }, { path: "/w/ws/.chili", kind: "tree" }],
    protectedAbsent: ["/w/ws/.git/hooks/pre-commit"],
  };
  const { profile, parameters, grants } = compileSeatbeltProfile(input);
  const param = (value: string) => parameters.find(([, v]) => v === value)?.[0];
  expect(profile).toContain(`(subpath (param "${param("/w/ws")}"))`);
  expect(profile).toContain(`(literal (param "${param("/w/extra.txt")}"))`);
  expect(profile).toContain(`(subpath (param "${param("/w/tmp")}"))`);
  expect(profile).toMatch(/\(deny file-read\* \(literal \(param "DENY_READ_\d+"\)\) \(subpath/u);
  expect(profile).toMatch(/\(deny file-write\* \(literal \(param "PROTECTED_\d+"\)\)\)/u);
  expect(profile).toContain('(deny file-write* (regex #"^/w/ws/\\.git/hooks/pre-commit(/.*)?$"))');
  expect(profile).toMatch(/\(deny file-link \(literal \(param "WRITE_FILE_\d+"\)\) \(literal \(param "WRITE_TREE_\d+"\)\) \(subpath/u);
  const anchors = [...profile.matchAll(/\(deny file-write-unlink \(require-all \(vnode-type DIRECTORY\) \(literal \(param "(ANCESTOR_\d+)"\)\)\)\)/gu)]
    .map((match) => parameters.find(([name]) => name === match[1])![1]).sort();
  expect(anchors).toEqual(["/w/granted", "/w/tmp", "/w/ws", "/w/ws/.git", "/w/ws/.git/hooks"]);
  // Protections come after every allowance.
  expect(profile.lastIndexOf("(allow file-write*")).toBeLessThan(profile.indexOf("(deny file-write* (literal (param \"PROTECTED"));
  expect(grants.filter((grant) => grant.kind === "write").map((grant) => grant.label)).toEqual([
    "可写目录 /w/ws", "允许写入区外文件 /w/extra.txt", "允许写入区外目录 /w/granted", "可写私有临时目录 /w/tmp",
  ]);
  compiles(input);
});

test("normalization: existing 'absent' objects are treated as existing, missing ones deny their topmost missing ancestor", () => {
  const base = root();
  mkdirSync(join(base, "ws", ".git"), { recursive: true });
  writeFileSync(join(base, "ws", "now-exists"), "x");
  const policy: SandboxPolicy = {
    filesystem: {
      readAll: true, denyRead: [], writeRoots: [{ path: join(base, "ws"), kind: "tree" }], protectedAncestors: [],
      protectedObjects: [
        { path: join(base, "ws", "now-exists"), kind: "file", absent: true, reason: "explicit-deny" },
        { path: join(base, "ws", ".husky", "_", "pre-commit"), kind: "file", absent: true, reason: "git-hooks" },
        { path: join(base, "ws", ".git", "config"), kind: "file", absent: true, reason: "git-control" },
      ],
    },
    network: { loopback: [], unixSockets: [], lan: [] },
  };
  const { input, offline } = normalizePolicy(policy, "refuse");
  expect(offline).toBe(true);
  expect(input.protectedExisting).toEqual([{ path: join(base, "ws", "now-exists"), kind: "file" }]);
  expect(input.protectedAbsent).toEqual([join(base, "ws", ".husky"), join(base, "ws", ".git", "config")]);
});

test("absent protected objects cannot appear through mkdir, case variants or renaming a prepared directory", () => {
  if (!onMacOs) return;
  const base = root();
  const ws = join(base, "ws");
  mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
  const { input } = normalizePolicy({
    filesystem: {
      readAll: true, denyRead: [], writeRoots: [{ path: ws, kind: "tree" }], protectedAncestors: [],
      protectedObjects: [
        { path: join(ws, ".git", "hooks", "pre-commit"), kind: "file", absent: true, reason: "git-hooks" },
        { path: join(ws, ".husky", "pre-commit"), kind: "file", absent: true, reason: "git-hooks" },
      ],
    },
    network: { loopback: [], unixSockets: [], lan: [] },
  }, "refuse");
  const { profile, parameters } = compileSeatbeltProfile(input);
  const script = [
    `echo x > "${ws}/.git/hooks/pre-commit"`, `echo x > "${ws}/.git/hooks/PRE-COMMIT"`, `echo x > "${ws}/.GIT/hooks/pre-commit"`,
    `mkdir "${ws}/.husky"`,
    `mkdir "${ws}/staged" && echo x > "${ws}/staged/pre-commit" && mv "${ws}/staged" "${ws}/.husky"`,
    `mkdir "${ws}/hooks2" && mv "${ws}/.git/hooks" "${ws}/hooks-moved"`,
    "true",
  ].map((line) => `( ${line} ) 2>/dev/null`).join("; ");
  const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, ...parameters.map(([k, v]) => `-D${k}=${v}`), "--", ...reaperArguments({ PATH: "/usr/bin:/bin" }, ["/bin/bash", "-c", script])], { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(existsSync(join(ws, ".git", "hooks", "pre-commit"))).toBe(false);
  expect(existsSync(join(ws, ".husky"))).toBe(false);
  expect(existsSync(join(ws, "hooks-moved"))).toBe(false);
  expect(existsSync(join(ws, "staged", "pre-commit"))).toBe(true);
});
