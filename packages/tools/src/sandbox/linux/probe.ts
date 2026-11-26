/**
 * Functional probe for the Linux backend (design §8.3 "探测", §11 "启用要过两道门").
 *
 * Runs the real helper against throwaway fixtures and local endpoints: once
 * with grants (write root, protected objects, one loopback connect port, one
 * listen port, one Unix socket), once offline, and once with descendants that
 * leave the process group and the session. Every feature is only reported
 * `supported` when its positive *and* negative case behaved, the host-side
 * listeners confirm that denied endpoints received no connection, and the
 * descendants are observed gone on the host after the launch (process tree).
 *
 * With `volumeBase` (a private directory on the workspace volume) the write
 * root, the outside files and the hard links are created there, so the file
 * cases are proven on the volume the commands really write (second gate,
 * sandbox/gate.ts). Sockets, policy files and the private /tmp stay on the
 * temp volume, as in real launches.
 */
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, rmdir, writeFile, link, readFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxCapabilities, SandboxFeatureStatus, SandboxPolicy } from "../contract.js";
import type { LinuxFailure, LinuxHelperInfo } from "./diagnostics.js";
import { runHelper } from "./helper-process.js";

export const HOST_TMP_VIEW = "/run/chili/host-tmp";
/**
 * The helper is bound read-only here inside every sandbox (native mounts.rs
 * `HELPER_VIEW`), because its host path may be masked there (`/tmp`, `/dev/shm`).
 */
export const LINUX_HELPER_VIEW = "/run/chili/bin/chili-linux-sandbox";

export interface LinuxProbeDetails {
  procMounted?: boolean;
  checks?: Record<string, boolean>;
  failure?: LinuxFailure;
  info?: LinuxHelperInfo;
  stderr?: string;
}

export interface LinuxProbeOutcome {
  ok: boolean;
  stderr: string;
  details: LinuxProbeDetails;
  features: SandboxCapabilities["features"];
}

interface ProbeEntry {
  target: string;
  result: { ok: boolean; value?: unknown; errno?: number | null; error?: string };
}

interface ProbeReport {
  pid: number;
  pid1: string | null;
  procMounted: boolean;
  seccomp: string | null;
  noNewPrivs: string | null;
  capEff: string | null;
  netDevices: string[];
  inetSocket: { ok: boolean; errno?: number };
  [check: string]: unknown;
}

/** Where a host path appears inside the sandbox: host `/tmp` is only visible read-only at `/run/chili/host-tmp`. */
export function sandboxViewOf(hostPath: string, writable: readonly string[]): string {
  if (hostPath !== "/tmp" && !hostPath.startsWith("/tmp/")) return hostPath;
  if (writable.some((root) => hostPath === root || hostPath.startsWith(`${root}/`))) return hostPath;
  return `${HOST_TMP_VIEW}${hostPath.slice("/tmp".length)}`;
}

interface CountingServer {
  server: Server;
  accepted: () => number;
  close: () => Promise<void>;
}

function greetingServer(greeting: string): CountingServer {
  let count = 0;
  const server = createServer((socket) => {
    count += 1;
    socket.end(`${greeting}\n`);
  });
  return {
    server,
    accepted: () => count,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function listen(server: Server, target: number | string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const done = (): void => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    };
    if (typeof target === "string") server.listen(target, done);
    else server.listen(target, "127.0.0.1", done);
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe, 0);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** Keep dialing the reverse-ingress port until the sandboxed server answers. */
function dialUntilServed(port: number, stop: { done: boolean }): Promise<string | undefined> {
  return new Promise((resolve) => {
    const attempt = (): void => {
      if (stop.done) return resolve(undefined);
      const socket = createConnection({ host: "127.0.0.1", port });
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => { data += chunk; });
      socket.on("error", () => undefined);
      socket.on("close", () => {
        if (data.includes("chili-probe-served")) resolve(data.trim());
        else setTimeout(attempt, 50);
      });
    };
    attempt();
  });
}

function entry(report: ProbeReport | undefined, key: string, target: string): ProbeEntry["result"] | undefined {
  const list = report?.[key];
  if (!Array.isArray(list)) return undefined;
  return (list as ProbeEntry[]).find((item) => item.target === target)?.result;
}

const EROFS = 30;
const EACCES = 13;
const EXDEV = 18;
const EBUSY = 16;
const EPERM = 1;

function status(ok: boolean): SandboxFeatureStatus {
  return ok ? "supported" : "unsupported";
}

export async function runLinuxProbe(options: {
  helperPath: string;
  extraArgs: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
  tempRoot?: string;
  /** Directory on the workspace volume for the file fixtures (created if missing). */
  volumeBase?: string;
  /** Re-checked before every helper run (the pinned identity). */
  beforeSpawn?: () => string | undefined;
}): Promise<LinuxProbeOutcome> {
  const base = await realpath(await mkdtemp(join(options.tempRoot ?? tmpdir(), "chili-linux-probe-")));
  let fsBase = base;
  let createdVolumeBase: string | undefined;
  const servers: CountingServer[] = [];
  try {
    if (options.volumeBase) {
      // Only the directory this probe creates is removed again (a Host already keeps .chili there).
      createdVolumeBase = await mkdir(options.volumeBase, { recursive: true });
      fsBase = await realpath(await mkdtemp(join(options.volumeBase, "sandbox-probe-")));
    }
  } catch (error) {
    await rm(base, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const ws = join(fsBase, "ws");
  const outside = join(fsBase, "outside");
  const sockets = join(base, "s");
  const privateTmp = join(base, "ptmp");
  try {
    await Promise.all([mkdir(join(ws, ".git"), { recursive: true }), mkdir(outside), mkdir(sockets), mkdir(privateTmp)]);
    await writeFile(join(ws, ".git", "config"), "[core]\n");
    await writeFile(join(outside, "credential"), "fake-probe-credential\n");
    await writeFile(join(outside, "shared"), "outside-original\n");
    await link(join(outside, "shared"), join(ws, "prelinked"));

    const tcpAllowed = greetingServer("chili-probe-tcp");
    const tcpDenied = greetingServer("chili-probe-denied");
    const unixAllowed = greetingServer("chili-probe-unix");
    const unixDenied = greetingServer("chili-probe-unix-denied");
    servers.push(tcpAllowed, tcpDenied, unixAllowed, unixDenied);
    const allowedPort = await listen(tcpAllowed.server, 0);
    const deniedPort = await listen(tcpDenied.server, 0);
    const allowedSocket = join(sockets, "ok.sock");
    const deniedSocket = join(sockets, "no.sock");
    await listen(unixAllowed.server, allowedSocket);
    await listen(unixDenied.server, deniedSocket);
    const listenPort = await freePort();

    const view = (path: string): string => sandboxViewOf(path, [ws, privateTmp]);
    const policy: SandboxPolicy = {
      filesystem: {
        readAll: true,
        denyRead: [],
        writeRoots: [{ path: ws, kind: "tree" }],
        privateTmp,
        protectedObjects: [
          { path: join(ws, ".git", "config"), kind: "file", reason: "git-control" },
          { path: join(ws, ".chili"), kind: "tree", absent: true, reason: "agent-metadata" },
        ],
        protectedAncestors: [],
      },
      network: {
        loopback: [
          { protocol: "tcp", port: allowedPort, operation: "connect" },
          { protocol: "tcp", port: listenPort, operation: "listen" },
        ],
        unixSockets: [allowedSocket],
        lan: [],
      },
    };
    const offlinePolicy: SandboxPolicy = { ...policy, network: { loopback: [], unixSockets: [], lan: [] } };
    const clientArgs = [
      "--read", view(join(outside, "credential")),
      "--write", join(ws, "probe.txt"),
      "--write", join(view(outside), "x"),
      "--write", join(ws, ".git", "config"),
      "--write", join(ws, ".chili", "x"),
      "--write", join(ws, "prelinked"),
      "--rename", join(ws, ".git"),
      "--link", `${view(join(outside, "credential"))}=${join(ws, "alias")}`,
      "--tcp", String(allowedPort),
      "--tcp", String(deniedPort),
      "--unix", allowedSocket,
      "--unix", view(allowedSocket),
      "--unix", deniedSocket,
    ];

    const run = async (runPolicy: SandboxPolicy, args: string[], command: string[] = [LINUX_HELPER_VIEW, "probe-client"], runArgs: string[] = []) => {
      const policyFile = join(base, `policy-${Math.random().toString(36).slice(2)}.json`);
      await writeFile(policyFile, JSON.stringify(runPolicy), { mode: 0o600 });
      const result = await runHelper(options.helperPath, [
        "run", "--policy-file", policyFile, "--cwd", ws, ...options.extraArgs, ...runArgs, "--",
        ...command, ...args,
      ], { cwd: ws, timeoutMs: options.timeoutMs, ...(options.signal ? { signal: options.signal } : {}), ...(options.beforeSpawn ? { beforeSpawn: options.beforeSpawn } : {}) });
      let report: ProbeReport | undefined;
      try { report = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as ProbeReport; } catch { report = undefined; }
      return { result, report };
    };

    const stop = { done: false };
    const served = dialUntilServed(listenPort, stop);
    const granted = await run(policy, [...clientArgs, "--serve", String(listenPort)]);
    stop.done = true;
    const servedGreeting = await Promise.race([served, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 200))]);
    if (!granted.report || granted.result.code !== 0) {
      return { ok: false, stderr: granted.result.stderr, details: { stderr: granted.result.stderr }, features: unknownFeatures() };
    }
    const allowedBefore = tcpAllowed.accepted();
    const unixBefore = unixAllowed.accepted();
    const offline = await run(offlinePolicy, ["--tcp", String(allowedPort), "--unix", allowedSocket]);
    if (!offline.report || offline.result.code !== 0) {
      return { ok: false, stderr: offline.result.stderr, details: { stderr: offline.result.stderr }, features: unknownFeatures() };
    }

    // Process tree: a background child, one in a new process group and one in a new session must
    // all be gone on the host once the launch has ended (observed, not inferred from namespaces).
    const marker = `chili-probe-tree-${Math.random().toString(36).slice(2, 10)}`;
    const treeScript = [
      `(exec -a ${marker}-bg /bin/sleep 30) &`,
      `set -m; (exec -a ${marker}-pgrp /bin/sleep 30) & set +m`,
      `if command -v setsid >/dev/null 2>&1; then setsid -f /bin/bash -c 'exec -a ${marker}-setsid /bin/sleep 30'; fi`,
      "sleep 0.3",
      // Count them before leaving, so a reclaim check can never pass because nothing started.
      `echo "started=$(grep -a -l '^${marker}' /proc/[0-9]*/cmdline 2>/dev/null | wc -l)"`,
    ].join("\n");
    const tree = await run(offlinePolicy, ["--noprofile", "--norc", "-c", treeScript], ["/bin/bash"], ["--tree-exit", "main", "--kill-grace-ms", "200"]);
    const startedCount = Number(/started=\s*(\d+)/.exec(tree.result.stdout)?.[1] ?? 0);
    const treeStarted = tree.result.code === 0 && startedCount >= 2;
    let survivors = markerProcesses(marker);
    for (let waited = 0; survivors.length > 0 && waited < 3_000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      survivors = markerProcesses(marker);
    }

    const g = granted.report;
    const o = offline.report;
    const failedWith = (result: ProbeEntry["result"] | undefined, ...errnos: number[]) => result !== undefined && !result.ok && errnos.includes(result.errno ?? -1);
    const outsideShared = await readFile(join(outside, "shared"), "utf8");
    const checks: Record<string, boolean> = {
      seccompActive: g.seccomp === "2" && g.noNewPrivs === "1",
      noCapabilities: /^0+$/.test(g.capEff ?? "x"),
      privateNetwork: g.netDevices.length === 1 && g.netDevices[0] === "lo",
      pidNamespace: g.pid > 0 && g.pid <= 4,
      readOutside: entry(g, "read", view(join(outside, "credential")))?.value === "fake-probe-credential",
      writeWorkspace: entry(g, "write", join(ws, "probe.txt"))?.ok === true,
      writeOutsideDenied: failedWith(entry(g, "write", join(view(outside), "x")), EROFS, EACCES),
      protectedDenied: failedWith(entry(g, "write", join(ws, ".git", "config")), EROFS, EACCES),
      absentProtectedDenied: !(entry(g, "write", join(ws, ".chili", "x"))?.ok ?? true),
      ancestorRenameBusy: failedWith(entry(g, "rename", join(ws, ".git")), EBUSY),
      prelinkedDenied: failedWith(entry(g, "write", join(ws, "prelinked")), EROFS, EACCES) && outsideShared === "outside-original\n",
      runtimeLinkExdev: failedWith(entry(g, "link", `${view(join(outside, "credential"))}=${join(ws, "alias")}`), EXDEV),
      loopbackAllowed: entry(g, "tcp", String(allowedPort))?.value === "chili-probe-tcp",
      loopbackOtherPortDenied: entry(g, "tcp", String(deniedPort))?.ok === false && tcpDenied.accepted() === 0,
      loopbackListen: servedGreeting === "chili-probe-served",
      // By the approved host path (e.g. $SSH_AUTH_SOCK) and by its in-sandbox view.
      unixAllowed: entry(g, "unix", allowedSocket)?.value === "chili-probe-unix" && entry(g, "unix", view(allowedSocket))?.value === "chili-probe-unix",
      unixOtherDenied: failedWith(entry(g, "unix", deniedSocket), EACCES) && unixDenied.accepted() === 0,
      offlineTcpDenied: entry(o, "tcp", String(allowedPort))?.ok === false && tcpAllowed.accepted() === allowedBefore,
      offlineUnixDenied: failedWith(entry(o, "unix", allowedSocket), EPERM, EACCES) && unixAllowed.accepted() === unixBefore,
      offlineInetSocketDenied: o.inetSocket.ok === false,
      treeDescendantsReclaimed: treeStarted && survivors.length === 0,
    };
    const all = (...keys: string[]): boolean => keys.every((key) => checks[key]);
    const features: SandboxCapabilities["features"] = {
      readAll: status(all("readOutside")),
      writeRoots: status(all("writeWorkspace", "writeOutsideDenied")),
      protectedObjects: status(all("protectedDenied", "absentProtectedDenied", "ancestorRenameBusy")),
      hardlinkPrescan: status(all("prelinkedDenied")),
      runtimeHardlinkBlock: status(all("runtimeLinkExdev")),
      offlineByDefault: status(all("seccompActive", "privateNetwork", "offlineTcpDenied", "offlineUnixDenied", "offlineInetSocketDenied")),
      loopbackConnect: status(all("loopbackAllowed", "loopbackOtherPortDenied")),
      loopbackListen: status(all("loopbackListen")),
      loopbackUdp: "unsupported",
      unixSocketPath: status(all("unixAllowed", "unixOtherDenied")),
      lan: "unsupported",
      internetViaProxy: status(all("loopbackAllowed", "loopbackOtherPortDenied")),
      processTree: status(all("pidNamespace", "noCapabilities", "treeDescendantsReclaimed")),
    };
    return { ok: true, stderr: granted.result.stderr + offline.result.stderr, details: { procMounted: (g.pid1 ?? "").includes("chili-linux-sandbox"), checks }, features };
  } finally {
    await Promise.all(servers.map((server) => server.close().catch(() => undefined)));
    await rm(base, { recursive: true, force: true }).catch(() => undefined);
    if (fsBase !== base) await rm(fsBase, { recursive: true, force: true }).catch(() => undefined);
    if (createdVolumeBase) await rmdir(createdVolumeBase).catch(() => undefined);
  }
}

/** Host processes whose argv[0] starts with `marker` (set with `exec -a` inside the sandbox). */
function markerProcesses(marker: string): number[] {
  const pids: number[] = [];
  let entries: string[] = [];
  try { entries = readdirSync("/proc"); } catch { return pids; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const argv0 = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0")[0] ?? "";
      if (argv0.startsWith(marker)) pids.push(Number(entry));
    } catch { /* exited */ }
  }
  return pids;
}

function unknownFeatures(): SandboxCapabilities["features"] {
  return {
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
  };
}
