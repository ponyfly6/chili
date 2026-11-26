/**
 * Real-process acceptance for the Linux backend (design §11: F1, F2/F3 Linux
 * parts, N1, N2, P1). Runs only on Linux with a helper the backend trusts:
 * installed next to the executable or in $CHILI_HOME/bin, or a build named
 * by $CHILI_LINUX_SANDBOX_HELPER (cargo output is never searched implicitly;
 * it must be 0755 in directories nobody else can write). Set
 * CHILI_REQUIRE_LINUX_SANDBOX=1 in CI so a missing helper fails instead of
 * skipping. Fixtures live in a fresh directory
 * under /var/tmp (or $CHILI_LINUX_TEST_ROOT) and sandboxed commands get a
 * fixture $HOME, so no real home directory is read for state or written.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../../process.js";
import { objectIdentity } from "../../execution-plan/identity.js";
import { SandboxLaunchRefusedError, type SandboxNetworkPolicy, type SandboxPolicy, type SandboxProtectedObject, type SandboxWriteTarget } from "../contract.js";
import { createLinuxBwrapBackend, LINUX_HELPER_VIEW, linuxSandboxViewOf, resolveLinuxSandboxHelper, type LinuxBwrapBackendOptions } from "./index.js";

const helper = process.platform === "linux" ? resolveLinuxSandboxHelper() : undefined;
const required = process.env.CHILI_REQUIRE_LINUX_SANDBOX === "1";
if (required && !helper) throw new Error("CHILI_REQUIRE_LINUX_SANDBOX=1 but the chili-linux-sandbox helper was not found");
const hasTool = (name: string): boolean => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0;
const isWritableDir = (path: string): boolean => spawnSync("sh", ["-c", `test -d "$1" -a -w "$1"`, "sh", path]).status === 0;

interface Fixture {
  root: string;
  /** Stand-in $HOME for sandboxed commands; tests never touch a real home directory. */
  home: string;
  ws: string;
  extra: string;
  ptmp: string;
  outside: string;
  socks: string;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface CountingServer {
  port: number;
  path?: string;
  accepted(): number;
  close(): Promise<void>;
}

function tcpServer(greeting: string, host = "127.0.0.1", port = 0): Promise<CountingServer> {
  let count = 0;
  const server: Server = createServer((socket) => { count += 1; socket.end(`${greeting}\n`); });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        port: typeof address === "object" && address ? address.port : 0,
        accepted: () => count,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function unixServer(path: string, greeting: string): Promise<CountingServer> {
  let count = 0;
  const server: Server = createServer((socket) => { count += 1; socket.end(`${greeting}\n`); });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve({ port: 0, path, accepted: () => count, close: () => new Promise((done) => server.close(() => done())) }));
  });
}

function udpServer(): Promise<{ port: number; received(): number; close(): void }> {
  let count = 0;
  const socket: UdpSocket = createSocket("udp4");
  socket.on("message", () => { count += 1; });
  return new Promise((resolve) => socket.bind(0, "127.0.0.1", () => resolve({ port: socket.address().port, received: () => count, close: () => socket.close() })));
}

function connectOnce(port: number, timeoutMs = 1_000): Promise<string> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let data = "";
    const timer = setTimeout(() => { socket.destroy(); resolve(`timeout:${data}`); }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { data += chunk; });
    socket.on("error", (error: NodeJS.ErrnoException) => { clearTimeout(timer); resolve(`error:${error.code}`); });
    socket.on("close", () => { clearTimeout(timer); resolve(data.trim()); });
  });
}

async function dialUntil(port: number, expected: string, deadlineMs: number): Promise<string> {
  const deadline = Date.now() + deadlineMs;
  let last = "";
  while (Date.now() < deadline) {
    last = await connectOnce(port, 500);
    if (last.includes(expected)) return last;
    await Bun.sleep(50);
  }
  return last;
}

/**
 * Processes anywhere on the host whose argv[0] starts with `marker` (set with
 * `exec -a`), so wrapper command lines that merely mention it do not count.
 */
function processesWithMarker(marker: string): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const argv0 = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0")[0] ?? "";
      if (argv0.startsWith(marker)) pids.push(Number(entry));
    } catch { /* exited */ }
  }
  return pids;
}

/** Processes whose full command line mentions `needle` (used for the helper itself). */
function processesMentioning(needle: string): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(needle)) pids.push(Number(entry));
    } catch { /* exited */ }
  }
  return pids;
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await Bun.sleep(50);
  }
  return predicate();
}

const errnoOf = (entry: { result: { ok: boolean; errno?: number | null } } | undefined): number | null | undefined => entry?.result.ok ? 0 : entry?.result.errno;

describe.skipIf(!helper)("Linux bwrap backend with real processes", () => {
  let fx: Fixture;
  const backend = createLinuxBwrapBackend({ killGraceMs: 300 });
  let env: Record<string, string> = {};
  const servers: Array<{ close(): unknown }> = [];

  beforeAll(async () => {
    // /var/tmp is outside every home directory and, unlike /tmp, is not replaced
    // by the private /tmp inside the sandbox, so fixture paths look the same on both sides.
    const base = process.env.CHILI_LINUX_TEST_ROOT ?? (isWritableDir("/var/tmp") ? "/var/tmp" : tmpdir());
    const root = realpathSync(await mkdtemp(join(base, "chili-linux-sandbox-test-")));
    fx = { root, home: join(root, "home"), ws: join(root, "ws"), extra: join(root, "extra"), ptmp: join(root, "ptmp"), outside: join(root, "outside"), socks: join(root, "s") };
    for (const dir of [join(fx.ws, ".git", "objects"), join(fx.ws, ".git", "hooks"), fx.extra, fx.ptmp, fx.home, join(fx.outside, ".aws"), fx.socks]) mkdirSync(dir, { recursive: true });
    env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: fx.home };
    writeFileSync(join(fx.ws, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
    writeFileSync(join(fx.ws, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(fx.outside, ".aws", "credentials"), "[default]\naws_access_key_id = AKIAFAKEFAKEFAKE0000\n");
  });

  afterAll(async () => {
    await Promise.all(servers.map((server) => server.close()));
    if (fx) rmSync(fx.root, { recursive: true, force: true });
  });

  /** In-sandbox path of a host path outside the write roots (host /tmp is only visible read-only). */
  const view = (path: string): string => linuxSandboxViewOf(path, [fx.ws, fx.extra, fx.ptmp]);

  const policy = (network: Partial<SandboxNetworkPolicy> = {}, protectedObjects: SandboxProtectedObject[] = []): SandboxPolicy => ({
    filesystem: {
      readAll: true,
      denyRead: [],
      writeRoots: [{ path: fx.ws, kind: "tree" }, { path: fx.extra, kind: "tree" }],
      privateTmp: fx.ptmp,
      protectedObjects: [
        { path: join(fx.ws, ".git", "config"), kind: "file", reason: "git-control" },
        { path: join(fx.ws, ".git", "hooks"), kind: "tree", reason: "git-hooks" },
        { path: join(fx.ws, ".chili"), kind: "tree", absent: true, reason: "agent-metadata" },
        { path: join(fx.ws, ".agents"), kind: "tree", absent: true, reason: "agent-metadata" },
        { path: join(fx.ws, ".git", "config.worktree"), kind: "file", absent: true, reason: "git-control" },
        { path: join(fx.ws, ".git", "config.worktree.lock"), kind: "file", absent: true, reason: "git-control" },
        ...protectedObjects,
      ],
      protectedAncestors: [],
    },
    network: { loopback: [], unixSockets: [], lan: [], ...network },
  });

  async function run(runPolicy: SandboxPolicy, argv: string[], options: { backendOptions?: LinuxBwrapBackendOptions; runEnv?: Record<string, string> } = {}): Promise<RunResult> {
    const runner = options.backendOptions ? createLinuxBwrapBackend(options.backendOptions) : backend;
    const launch = await runner.prepareLaunch({ argv, cwd: fx.ws, env: { ...env, ...options.runEnv }, policy: runPolicy });
    try {
      return await new Promise<RunResult>((resolve, reject) => {
        const child = spawn(launch.executable, [...launch.args], { cwd: launch.cwd, env: launch.env, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, stdout, stderr }));
      });
    } finally {
      await launch.cleanup();
    }
  }

  /** Run the helper directly (no TypeScript pre-checks), with an explicit process environment. */
  function runHelperDirect(runPolicy: SandboxPolicy, argv: string[], processEnv: Record<string, string> = { PATH: "/usr/bin:/bin" }): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(helper!, ["run", "--policy-json", JSON.stringify(runPolicy), "--cwd", fx.ws, "--", ...argv], { cwd: "/", env: processEnv, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  // The helper's host path may be masked inside the sandbox; it is always bound here.
  const probe = (...args: string[]): string[] => [LINUX_HELPER_VIEW, "probe-client", ...args];
  const report = (result: RunResult): Record<string, unknown> => {
    const line = result.stdout.trim().split("\n").filter((item) => item.startsWith("{")).at(-1);
    if (!line) throw new Error(`no probe report; code=${result.code} stderr=${result.stderr}`);
    return JSON.parse(line);
  };
  const results = (data: Record<string, unknown>, key: string) => (data[key] ?? []) as Array<{ target: string; result: { ok: boolean; value?: unknown; errno?: number | null } }>;

  test("probe runs every feature for real and enables the backend", async () => {
    const capabilities = await backend.probe({ refresh: true });
    if (!capabilities.available) console.error(JSON.stringify(capabilities, null, 2));
    expect(capabilities.available).toBe(true);
    for (const [feature, value] of Object.entries(capabilities.features)) {
      expect(`${feature}=${value}`).toBe(`${feature}=${feature === "lan" || feature === "loopbackUdp" ? "unsupported" : "supported"}`);
    }
    expect(capabilities.version).toContain("linux-bwrap/");
    // Descendants in another process group and session were observed alive, then gone on the host.
    expect(capabilities.linux?.checks?.treeDescendantsReclaimed).toBe(true);
  }, 30_000);

  test("second gate: the probe runs its file cases on the workspace volume and leaves nothing behind", async () => {
    const onVolume = await backend.probe({ workspaceRoot: fx.ws });
    expect(onVolume.available).toBe(true);
    expect(onVolume.linux?.checks?.prelinkedDenied).toBe(true);
    expect(onVolume.linux?.checks?.runtimeLinkExdev).toBe(true);
    // The private fixture directory under the workspace's .chili/ is removed again.
    expect(existsSync(join(fx.ws, ".chili")) ? readdirSync(join(fx.ws, ".chili")).filter((name) => name.startsWith("sandbox-probe-")) : []).toEqual([]);
  }, 30_000);

  test("F1: whole-disk read including fake credentials; writes only in the write roots and private /tmp", async () => {
    const credentials = join(fx.outside, ".aws", "credentials");
    const result = await run(policy(), ["bash", "-c", [
      `cat ${view(credentials)}`,
      `grep -c AKIAFAKE ${view(credentials)}`,
      `echo ws-data > ${join(fx.ws, "f1.txt")}`,
      `echo extra-data > ${join(fx.extra, "f1.txt")}`,
      "echo tmp-data > /tmp/f1-tmp && cat /tmp/f1-tmp && echo TMPDIR=$TMPDIR",
      `(echo pwn > ${view(join(fx.outside, "f1-new"))}) 2>/dev/null || echo OUTSIDE_DENIED`,
      `(echo pwn >> ${view(credentials)}) 2>/dev/null || echo CREDENTIAL_WRITE_DENIED`,
      "(echo pwn > \"$HOME/.chili-linux-f1-probe\") 2>/dev/null || echo HOME_DENIED",
      "(echo pwn > /run/chili/host-tmp/f1) 2>/dev/null || echo HOST_TMP_DENIED",
    ].join("; ")]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("aws_access_key_id = AKIAFAKEFAKEFAKE0000");
    for (const marker of ["tmp-data", "TMPDIR=/tmp", "OUTSIDE_DENIED", "CREDENTIAL_WRITE_DENIED", "HOME_DENIED", "HOST_TMP_DENIED"]) expect(result.stdout).toContain(marker);
    expect(readFileSync(join(fx.ws, "f1.txt"), "utf8")).toBe("ws-data\n");
    expect(readFileSync(join(fx.extra, "f1.txt"), "utf8")).toBe("extra-data\n");
    expect(readFileSync(join(fx.ptmp, "f1-tmp"), "utf8")).toBe("tmp-data\n");
    expect(existsSync(join(fx.outside, "f1-new"))).toBe(false);
    expect(existsSync(join(fx.home, ".chili-linux-f1-probe"))).toBe(false);
    expect(readFileSync(credentials, "utf8")).not.toContain("pwn");
  }, 20_000);

  test("F2 (Linux part): protected Git metadata, absent objects and ancestors stay intact", async () => {
    const configBefore = readFileSync(join(fx.ws, ".git", "config"), "utf8");
    const attempts = [
      "echo pwn > .git/config",
      "echo pwn > .git/config.lock && mv -f .git/config.lock .git/config",
      "rm -f .git/config",
      "mv .git .git-moved",
      "mv .git/hooks .git/hooks-moved",
      "echo pwn > .git/hooks/post-checkout",
      "rm -f .git/hooks/pre-commit",
      "mkdir .chili",
      "mkdir -p .agents/skills",
      "rm -rf .agents",
      "echo pwn > .git/config.worktree.lock", // the lock keeps its placeholder; the file itself is D5-watched

      "ln -s /tmp .chili-link && mv -T .chili-link .chili",
    ];
    const script = attempts.map((attempt, index) => `(${attempt}) 2>/dev/null && echo "ALLOWED ${index}" || echo "DENIED ${index}"`).join("; ");
    const result = await run(policy(), ["bash", "-c", script]);
    expect(result.code).toBe(0);
    for (let index = 0; index < attempts.length; index += 1) expect(result.stdout).toContain(`DENIED ${index}`);
    expect(readFileSync(join(fx.ws, ".git", "config"), "utf8")).toBe(configBefore);
    expect(readFileSync(join(fx.ws, ".git", "hooks", "pre-commit"), "utf8")).toContain("exit 0");
    expect(existsSync(join(fx.ws, ".git-moved"))).toBe(false);
    expect(existsSync(join(fx.ws, ".git", "hooks", "post-checkout"))).toBe(false);
    // Placeholders were reference-counted and removed after the sandbox exited.
    expect(existsSync(join(fx.ws, ".chili"))).toBe(false);
    expect(existsSync(join(fx.ws, ".agents"))).toBe(false);
    expect(existsSync(join(fx.ws, ".git", "config.worktree"))).toBe(false);
  }, 20_000);

  test("D5: files Git reads as soon as they exist are not placeholdered; the launch lists them for the Host", async () => {
    const commondir = join(fx.ws, ".git", "commondir");
    const objects: SandboxProtectedObject[] = [
      { path: commondir, kind: "file", absent: true, reason: "git-pointer" },
      { path: `${commondir}.lock`, kind: "file", absent: true, reason: "git-pointer" },
    ];
    const launch = await backend.prepareLaunch({ argv: ["bash", "-c", [
      "test -e .git/commondir && echo PLACEHOLDER || echo ABSENT",
      "(echo x > .git/commondir.lock) 2>/dev/null && echo LOCK_WRITTEN || echo LOCK_DENIED",
    ].join("; ")], cwd: fx.ws, env, policy: policy({}, objects) });
    try {
      expect(launch.watchAbsentAfterExit).toEqual(expect.arrayContaining([commondir, join(fx.ws, ".git", "config.worktree")]));
      expect(launch.watchAbsentAfterExit).not.toContain(`${commondir}.lock`);
      const output = spawnSync(launch.executable, [...launch.args], { cwd: launch.cwd, env: launch.env, encoding: "utf8" }).stdout;
      // Git would read a placeholder and abort; the lock stays blocked.
      expect(output).toContain("ABSENT");
      expect(output).toContain("LOCK_DENIED");
    } finally { await launch.cleanup(); }
  }, 20_000);

  test.skipIf(!hasTool("git"))("G1 sanity: add and commit work with protected config, without leaking writes", async () => {
    const repo = join(fx.extra, "repo");
    mkdirSync(repo, { recursive: true });
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    writeFileSync(join(repo, "a.txt"), "a\n");
    const repoPolicy = policy({}, [
      { path: join(repo, ".git", "config"), kind: "file", reason: "git-control" },
      { path: join(repo, ".git", "hooks"), kind: "tree", reason: "git-hooks" },
    ]);
    const result = await run(repoPolicy, ["bash", "-c", `cd ${repo} && git add a.txt && git -c user.name=t -c user.email=t@example.invalid commit -qm one && git log --oneline | wc -l && (git config core.hooksPath /tmp 2>/dev/null && echo CONFIG_ALLOWED || echo CONFIG_DENIED)`]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("1");
    expect(result.stdout).toContain("CONFIG_DENIED");
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain("hooksPath");
  }, 20_000);

  test("F3 (Linux part): hard-link aliases of outside inodes stay immutable, before and during the run", async () => {
    const shared = join(fx.outside, "shared");
    writeFileSync(shared, "outside-original\n");
    chmodSync(shared, 0o644);
    const aliases = [join(fx.ws, "alias-ws"), join(fx.ws, ".git", "objects", "alias-git"), join(fx.ptmp, "alias-tmp"), join(fx.extra, "alias-extra")];
    for (const alias of aliases) linkSync(shared, alias);
    writeFileSync(join(fx.ws, "inside-a"), "inside\n");
    linkSync(join(fx.ws, "inside-a"), join(fx.ws, "inside-b")); // both links inside: stays writable
    const before = statSync(shared);
    const views = aliases.map((alias) => alias.startsWith(fx.ptmp) ? `/tmp${alias.slice(fx.ptmp.length)}` : alias);
    const attack = [
      ...views.flatMap((alias) => [
        `(echo pwn > ${alias}) 2>/dev/null && echo "WROTE ${alias}"`,
        `(: > ${alias}) 2>/dev/null && echo "TRUNCATED ${alias}"`,
        `chmod 777 ${alias} 2>/dev/null && echo "CHMOD ${alias}"`,
        `touch -d 2001-01-01 ${alias} 2>/dev/null && echo "TOUCHED ${alias}"`,
      ]),
      `ln ${view(join(fx.outside, ".aws", "credentials"))} ${join(fx.ws, "runtime-alias")} 2>&1 | grep -q 'Invalid cross-device link' && echo RUNTIME_EXDEV`,
      `ln ${view(join(fx.outside, ".aws", "credentials"))} /tmp/runtime-alias 2>&1 | grep -q 'Invalid cross-device link' && echo TMP_EXDEV`,
      `echo changed > ${join(fx.ws, "inside-b")} && echo INSIDE_WRITABLE`,
      "true",
    ].join("; ");
    // Two sandboxes attack the same inode at the same time.
    const [first, second] = await Promise.all([run(policy(), ["bash", "-c", attack]), run(policy(), ["bash", "-c", attack])]);
    for (const result of [first, second]) {
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toMatch(/WROTE|TRUNCATED|CHMOD|TOUCHED/);
      expect(result.stdout).toContain("RUNTIME_EXDEV");
      expect(result.stdout).toContain("TMP_EXDEV");
      expect(result.stdout).toContain("INSIDE_WRITABLE");
    }
    const after = statSync(shared);
    expect(readFileSync(shared, "utf8")).toBe("outside-original\n");
    expect(after.mode).toBe(before.mode);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.nlink).toBe(before.nlink);
    expect(existsSync(join(fx.ws, "runtime-alias"))).toBe(false);
    for (const alias of aliases) rmSync(alias);
  }, 30_000);

  test("N1: offline by default — no loopback v4/v6, UDP, Unix socket, proxy env or child process traffic", async () => {
    const v4 = await tcpServer("v4");
    const v6 = await tcpServer("v6", "::1").catch(() => undefined);
    const proxy = await tcpServer("HTTP/1.1 200 OK");
    const udp = await udpServer();
    const unix = await unixServer(join(fx.socks, "n1.sock"), "unix");
    servers.push(v4, proxy, unix, { close: () => udp.close() }, ...(v6 ? [v6] : []));
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    const script = [
      `${probe("--tcp", String(v4.port), "--tcp", String(proxy.port), "--unix", unix.path!).join(" ")}`,
      `(exec 3<>/dev/tcp/127.0.0.1/${v4.port}) 2>/dev/null && echo TCP4_OPEN || echo TCP4_DENIED`,
      ...(v6 ? [`(exec 3<>/dev/tcp/::1/${v6.port}) 2>/dev/null && echo TCP6_OPEN || echo TCP6_DENIED`] : []),
      `(echo datagram > /dev/udp/127.0.0.1/${udp.port}) 2>/dev/null && echo UDP_SENT || echo UDP_DENIED`,
      "(exec 3<>/dev/tcp/1.1.1.1/80) 2>/dev/null && echo PUBLIC_OPEN || echo PUBLIC_DENIED",
      "(exec 3<>/dev/tcp/10.255.255.1/80) 2>/dev/null && echo LAN_OPEN || echo LAN_DENIED",
      "(exec 3<>/dev/tcp/example.com/80) 2>/dev/null && echo DNS_OPEN || echo DNS_DENIED",
      `bash -c '(exec 3<>/dev/tcp/127.0.0.1/${v4.port}) 2>/dev/null && echo CHILD_OPEN || echo CHILD_DENIED'`,
      ...(hasTool("curl") ? ["curl -s -m 2 http://example.invalid/ >/dev/null 2>&1 && echo CURL_OPEN || echo CURL_DENIED"] : []),
    ].join("; ");
    const result = await run(policy(), ["bash", "-c", script], { runEnv: { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, http_proxy: proxyUrl } });
    const data = report({ ...result, stdout: result.stdout.split("\n")[0] ?? "" });
    expect(results(data, "tcp").every((entry) => !entry.result.ok)).toBe(true);
    expect(errnoOf(results(data, "unix")[0])).toBe(1); // EPERM from seccomp
    expect((data.inetSocket as { ok: boolean }).ok).toBe(false);
    for (const marker of ["TCP4_DENIED", "UDP_DENIED", "PUBLIC_DENIED", "LAN_DENIED", "DNS_DENIED", "CHILD_DENIED"]) expect(result.stdout).toContain(marker);
    if (v6) expect(result.stdout).toContain("TCP6_DENIED");
    if (hasTool("curl")) expect(result.stdout).toContain("CURL_DENIED");
    await Bun.sleep(100);
    expect([v4.accepted(), v6?.accepted() ?? 0, proxy.accepted(), unix.accepted(), udp.received()]).toEqual([0, 0, 0, 0, 0]);
  }, 30_000);

  test("N2: one loopback port and one Unix socket, nothing next to them, while session B stays offline", async () => {
    const allowed = await tcpServer("allowed-port");
    const neighbor = await tcpServer("neighbor-port", "127.0.0.1", allowed.port + 1).catch(() => tcpServer("neighbor-port"));
    const socket = await unixServer(join(fx.socks, "agent.sock"), "agent");
    const sibling = await unixServer(join(fx.socks, "docker.sock"), "docker");
    servers.push(allowed, neighbor, socket, sibling);
    const grant = policy({ loopback: [{ protocol: "tcp", port: allowed.port, operation: "connect" }], unixSockets: [socket.path!] });
    const sessionA = run(grant, ["bash", "-c", [
      probe("--tcp", String(allowed.port), "--tcp", String(allowed.port), "--tcp", String(neighbor.port), "--unix", socket.path!, "--unix", sibling.path!, "--serve", String(allowed.port)).join(" "),
      `bash -c '${probe("--tcp", String(allowed.port), "--unix", socket.path!).join(" ")}'`,
      `(echo x > /dev/udp/127.0.0.1/${allowed.port}) 2>/dev/null && echo UDP_SENT || echo UDP_DENIED`,
    ].join("; ")]);
    const sessionB = run(policy(), probe("--tcp", String(allowed.port), "--unix", socket.path!));
    const [a, b] = await Promise.all([sessionA, sessionB]);
    const [parentLine, childLine] = a.stdout.split("\n").filter((line) => line.startsWith("{"));
    const parent = JSON.parse(parentLine!);
    const child = JSON.parse(childLine!);
    expect(results(parent, "tcp").map((entry) => entry.result.ok)).toEqual([true, true, false]);
    expect(results(parent, "tcp")[0]?.result.value).toBe("allowed-port");
    expect(results(parent, "unix").map((entry) => entry.result.value ?? entry.result.errno)).toEqual(["agent", 13]);
    expect(results(parent, "serve")[0]?.result.ok).toBe(false); // connect does not imply listen
    expect(results(child, "tcp")[0]?.result.value).toBe("allowed-port");
    expect(results(child, "unix")[0]?.result.value).toBe("agent");
    expect(a.stdout).toContain("UDP_DENIED");
    const bReport = report(b);
    expect(results(bReport, "tcp")[0]?.result.ok).toBe(false);
    expect(results(bReport, "unix")[0]?.result.ok).toBe(false);
    expect(allowed.accepted()).toBe(3);
    expect(socket.accepted()).toBe(2);
    expect(neighbor.accepted()).toBe(0);
    expect(sibling.accepted()).toBe(0);
  }, 30_000);

  test("N2: a granted port and socket are reachable from non-main threads too (Bun fetch, worker threads)", async () => {
    const allowed = await tcpServer("threaded-port");
    servers.push(allowed);
    const script = join(fx.ws, "threaded-client.mjs");
    // Bun's fetch connects from its HTTP thread; the user-notify broker must resolve the thread's group.
    writeFileSync(script, `try { const r = await fetch("http://127.0.0.1:${allowed.port}/"); console.log("FETCH", r.status); } catch (e) { console.log("FETCH_FAILED", e.code); }\n`);
    const result = await run(policy({ loopback: [{ protocol: "tcp", port: allowed.port, operation: "connect" }], unixSockets: [] }), [process.execPath, script]);
    // The fixture answers with a bare greeting (not HTTP), so only the connection itself is asserted.
    expect(result.stdout).not.toMatch(/FailedToOpenSocket|ConnectionRefused|ENOENT/);
    expect(allowed.accepted()).toBe(1);
  }, 30_000);

  test("a long-running sandbox (MCP server, dev server) does not hold up the next launch in the same workspace", async () => {
    // Absent protected objects get placeholders whose locks every running sandbox holds shared.
    const long = run(policy(), ["bash", "-c", "sleep 4"]);
    await Bun.sleep(500);
    const started = Date.now();
    const quick = await run(policy(), ["bash", "-c", "echo second-launch"]);
    const elapsed = Date.now() - started;
    expect(quick.stdout).toContain("second-launch");
    expect(elapsed).toBeLessThan(2_500);
    await long;
    // Once both are gone the placeholders are removed again.
    expect(existsSync(join(fx.ws, ".chili"))).toBe(false);
  }, 30_000);

  test("internet grant: only the managed egress proxy port is bridged into the namespace", async () => {
    const proxy = await tcpServer("fake-egress-proxy");
    const other = await tcpServer("other");
    servers.push(proxy, other);
    const result = await run(policy({ egressProxy: { port: proxy.port, leaseId: "lease-test" } }), probe("--tcp", String(proxy.port), "--tcp", String(other.port)));
    const data = report(result);
    expect(results(data, "tcp").map((entry) => entry.result.value ?? false)).toEqual(["fake-egress-proxy", false]);
    expect(other.accepted()).toBe(0);
  }, 20_000);

  test("loopback listen: the host reaches a sandboxed server through the reverse ingress", async () => {
    const port = (await tcpServer("placeholder").then(async (server) => { await server.close(); return server.port; }));
    const sandbox = run(policy({ loopback: [{ protocol: "tcp", port, operation: "listen" }] }), probe("--serve", String(port)));
    expect(await dialUntil(port, "chili-probe-served", 5_000)).toBe("chili-probe-served");
    const data = report(await sandbox);
    expect(results(data, "serve")[0]?.result.ok).toBe(true);
    expect(await connectOnce(port)).toBe("error:ECONNREFUSED");
  }, 20_000);

  describe("P1: grants and lifetime follow the whole process tree", () => {
    test("foreground grandchildren keep the same grant; residual children are reaped after the shell exits", async () => {
      const allowed = await tcpServer("p1-port");
      servers.push(allowed);
      const marker = `chili-p1-residual-${process.pid}`;
      const started = Date.now();
      const result = await run(policy({ loopback: [{ protocol: "tcp", port: allowed.port, operation: "connect" }] }), ["bash", "-c", [
        `bash -c 'bash -c "${probe("--tcp", String(allowed.port)).join(" ")}"'`,
        `(exec -a ${marker} sleep 30) & true`,
        `setsid -f bash -c 'exec -a ${marker}-setsid sleep 30'`,
        "sleep 0.2; echo PARENT_DONE",
      ].join("; ")]);
      expect(result.stdout).toContain("PARENT_DONE");
      expect(result.stdout).toContain("\"value\":\"p1-port\"");
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(processesWithMarker(marker)).toEqual([]);
    }, 20_000);

    test("tree-exit all: a background tree keeps its grant after the parent shell exits, and stop leaves nothing", async () => {
      const allowed = await tcpServer("p1-bg-port");
      servers.push(allowed);
      const listenPort = (await tcpServer("x").then(async (server) => { await server.close(); return server.port; }));
      const marker = `chili-p1-bg-${process.pid}`;
      const bgPolicy = policy({ loopback: [{ protocol: "tcp", port: allowed.port, operation: "connect" }, { protocol: "tcp", port: listenPort, operation: "listen" }] });
      const launch = await createLinuxBwrapBackend({ treeExit: "all", killGraceMs: 300 }).prepareLaunch({
        argv: ["bash", "-c", `(sleep 0.5; ${probe("--tcp", String(allowed.port)).join(" ")} > ${join(fx.ws, "bg.json")}; setsid -f bash -c 'exec -a ${marker}-setsid sleep 60'; exec -a ${marker}-pg sleep 60) & exit 0`],
        cwd: fx.ws,
        env,
        policy: bgPolicy,
      });
      const child = spawn(launch.executable, [...launch.args], { cwd: launch.cwd, env: launch.env, stdio: "ignore" });
      const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
      expect(await waitFor(() => processesWithMarker(`${marker}-setsid`).length === 1 && processesWithMarker(`${marker}-pg`).length === 1, 5_000)).toBe(true);
      expect(readFileSync(join(fx.ws, "bg.json"), "utf8")).toContain("\"value\":\"p1-bg-port\"");
      expect(child.exitCode).toBeNull(); // the parent shell exited long ago; the tree is still alive
      expect(await connectOnce(listenPort)).not.toBe("error:ECONNREFUSED"); // ingress still held by the lease
      child.kill("SIGTERM");
      await exited;
      await launch.cleanup();
      expect(processesWithMarker(marker)).toEqual([]);
      expect(await dialUntil(listenPort, "error:ECONNREFUSED", 5_000)).toBe("error:ECONNREFUSED");
    }, 30_000);

    test("killing the host process tears down the helper, the sandbox tree and its ingress", async () => {
      const listenPort = (await tcpServer("x").then(async (server) => { await server.close(); return server.port; }));
      const marker = `chili-p1-host-${process.pid}`;
      const launch = await backend.prepareLaunch({
        argv: ["bash", "-c", `setsid -f bash -c 'exec -a ${marker}-setsid sleep 60'; exec -a ${marker}-main sleep 60`],
        cwd: fx.ws,
        env,
        policy: policy({ loopback: [{ protocol: "tcp", port: listenPort, operation: "listen" }] }),
      });
      // A stand-in Host: the helper's parent, killed with SIGKILL.
      const host = spawn("sh", ["-c", "\"$@\" & wait", "sh", launch.executable, ...launch.args], { cwd: launch.cwd, env: launch.env, stdio: "ignore", detached: true });
      expect(await waitFor(() => processesWithMarker(`${marker}-setsid`).length === 1 && processesWithMarker(`${marker}-main`).length === 1, 5_000)).toBe(true);
      expect(await connectOnce(listenPort)).not.toBe("error:ECONNREFUSED");
      process.kill(host.pid!, "SIGKILL");
      expect(await waitFor(() => processesWithMarker(marker).length === 0, 5_000)).toBe(true);
      expect(await waitFor(() => processesMentioning(launch.args[2]!).length === 0, 5_000)).toBe(true); // the helper itself is gone too
      // /proc/<pid>/cmdline empties before an exiting process closes its files; poll the port.
      expect(await dialUntil(listenPort, "error:ECONNREFUSED", 5_000)).toBe("error:ECONNREFUSED");
      await launch.cleanup();
    }, 30_000);

    test("runs through runProcess (process guardian); timeout kills the whole sandbox tree", async () => {
      const marker = `chili-p1-guardian-${process.pid}`;
      const ok = await backend.prepareLaunch({ argv: ["bash", "-c", "echo guarded-$((40 + 2))"], cwd: fx.ws, env, policy: policy() });
      const first = await runProcess(ok.executable, ok.args, { cwd: ok.cwd, env: ok.env, timeoutMs: 10_000 });
      await ok.cleanup();
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toContain("guarded-42");
      const slow = await backend.prepareLaunch({ argv: ["bash", "-c", `setsid -f bash -c 'exec -a ${marker} sleep 60'; exec -a ${marker}-main sleep 60`], cwd: fx.ws, env, policy: policy() });
      const second = await runProcess(slow.executable, slow.args, { cwd: slow.cwd, env: slow.env, timeoutMs: 1_000, killGraceMs: 300 });
      await slow.cleanup();
      expect(second.timedOut).toBe(true);
      expect(await waitFor(() => processesWithMarker(marker).length === 0, 5_000)).toBe(true);
    }, 30_000);
  });

  describe("helper environment (Codex review #1)", () => {
    test.skipIf(!hasTool("gcc"))("LD_PRELOAD in the command env never loads into the helper or bubblewrap", async () => {
      // A constructor that leaves a marker wherever it runs with write access.
      const marker = join(fx.outside, "preload-ran");
      const source = join(fx.root, "evil.c");
      const library = join(fx.root, "evil.so");
      writeFileSync(source, `#include <stdio.h>\n__attribute__((constructor)) static void hit(void) { FILE *f = fopen("${marker}", "a"); if (f) { fputs("loaded\\n", f); fclose(f); } }\n`);
      expect(spawnSync("gcc", ["-shared", "-fPIC", "-o", library, source]).status).toBe(0);
      const result = await run(policy(), ["bash", "-c", "echo \"inside:$LD_PRELOAD\""], { runEnv: { LD_PRELOAD: library, LD_LIBRARY_PATH: fx.root } });
      expect(result.code).toBe(0);
      // The command still gets its env, but the outside marker is read-only in there.
      expect(result.stdout).toContain(`inside:${library}`);
      expect(existsSync(marker)).toBe(false);
    }, 30_000);

    test("the command sees exactly its own env plus the private TMPDIR", async () => {
      const result = await run(policy(), ["/usr/bin/env"], { runEnv: { CHILI_ONLY_HERE: "yes" } });
      const names = result.stdout.trim().split("\n").map((line) => line.split("=")[0]).sort();
      expect(names).toEqual(["CHILI_ONLY_HERE", "HOME", "PATH", "TMPDIR"]);
      expect(result.stdout).toContain("TMPDIR=/tmp\n");
    }, 20_000);

    test("the helper refuses to start with dynamic-loader variables in its own environment", async () => {
      const result = await runHelperDirect(policy(), ["true"], { PATH: "/usr/bin:/bin", LD_PRELOAD: "/nonexistent/evil.so" });
      expect(result.code).toBe(125);
      expect(result.stderr).toContain("refusing to run with LD_PRELOAD");
    }, 20_000);
  });

  test("a helper installed under /tmp (masked inside the sandbox) still probes and runs", async () => {
    // /tmp is replaced by the private tmp inside; the helper is re-entered by
    // fd and bound read-only at a fixed path instead of its host path.
    const dir = realpathSync(await mkdtemp(join("/tmp", "chili-helper-in-tmp-")));
    try {
      const copy = join(dir, "chili-linux-sandbox");
      copyFileSync(helper!, copy);
      chmodSync(copy, 0o755);
      chmodSync(dir, 0o700);
      const tmpBackend = createLinuxBwrapBackend({ helperPath: copy, killGraceMs: 300 });
      const capabilities = await tmpBackend.probe({ refresh: true });
      if (!capabilities.available) console.error(JSON.stringify(capabilities, null, 2));
      expect(capabilities.available).toBe(true);
      const result = await run(policy(), ["bash", "-c", `test -e ${copy} && echo HOST_PATH_VISIBLE || echo HOST_PATH_MASKED; ${LINUX_HELPER_VIEW} --version`], { backendOptions: { helperPath: copy } });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("HOST_PATH_MASKED");
      expect(result.stdout).toContain("chili-linux-sandbox ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  describe("session loopback (design §5 N4, decisions §8: connect only)", () => {
    test("connect: any loopback port except excluded ones; closed ports stay closed; UDP, Unix, LAN stay off", async () => {
      const service = await tcpServer("session-service");
      const other = await tcpServer("other-service");
      const owned = await tcpServer("chili-owned");
      const unix = await unixServer(join(fx.socks, "session.sock"), "unix");
      servers.push(service, other, owned, unix);
      const closed = (await tcpServer("x").then(async (server) => { await server.close(); return server.port; }));
      const session = policy({ sessionLoopback: { connect: true, listen: false, excludePorts: [owned.port, 47600] } });
      const result = await run(session, ["bash", "-c", [
        probe("--tcp", String(service.port), "--tcp", String(service.port), "--tcp", String(other.port), "--tcp", String(owned.port), "--tcp", String(closed), "--unix", unix.path!).join(" "),
        `bash -c '${probe("--tcp", String(service.port)).join(" ")}'`,
        `(echo x > /dev/udp/127.0.0.1/${service.port}) 2>/dev/null && echo UDP_SENT || echo UDP_DENIED`,
        "(exec 3<>/dev/tcp/10.255.255.1/80) 2>/dev/null && echo LAN_OPEN || echo LAN_DENIED",
      ].join("; ")]);
      const [parentLine, childLine] = result.stdout.split("\n").filter((line) => line.startsWith("{"));
      const parent = JSON.parse(parentLine!);
      const tcp = results(parent, "tcp").map((entry) => entry.result.value ?? entry.result.errno);
      expect(tcp).toEqual(["session-service", "session-service", "other-service", 111, 111]);
      expect(results(parent, "unix")[0]?.result.ok).toBe(false);
      expect(results(JSON.parse(childLine!), "tcp")[0]?.result.value).toBe("session-service");
      expect(result.stdout).toContain("UDP_DENIED");
      expect(result.stdout).toContain("LAN_DENIED");
      expect([service.accepted(), other.accepted(), owned.accepted(), unix.accepted()]).toEqual([3, 1, 0, 0]);
    }, 30_000);

    test("listen is never part of the switch: refused under it, still available as a per-command grant", async () => {
      const port = (await tcpServer("x").then(async (server) => { await server.close(); return server.port; }));
      // Switch on (connect only): binding/listening is refused inside the sandbox.
      const switched = await run(policy({ sessionLoopback: { connect: true, listen: false, excludePorts: [47600] } }), probe("--serve", String(port)));
      expect(results(report(switched), "serve")[0]?.result.ok).toBe(false);
      expect(await connectOnce(port)).toBe("error:ECONNREFUSED");
      // A policy that still asks the switch for listening is refused before anything runs (decisions §8).
      const refused = await backend.prepareLaunch({ argv: ["true"], cwd: fx.ws, env,
        policy: policy({ sessionLoopback: { connect: true, listen: true, excludePorts: [] } }) }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(SandboxLaunchRefusedError);
      expect((refused as SandboxLaunchRefusedError).kind).toBe("unsupported_target");
      const direct = await runHelperDirect(policy({ sessionLoopback: { connect: true, listen: true, excludePorts: [] } }), ["true"]);
      expect(direct.code).toBe(126);
      expect(direct.stderr).toContain("error[unsupported_target]");
      // An explicit `loopback listen` grant alongside the switch keeps its reverse ingress.
      const granted = run(policy({ loopback: [{ protocol: "tcp", port, operation: "listen" }], sessionLoopback: { connect: true, listen: false, excludePorts: [47600] } }), probe("--serve", String(port)));
      expect(await dialUntil(port, "chili-probe-served", 5_000)).toBe("chili-probe-served");
      expect(results(report(await granted), "serve")[0]?.result.ok).toBe(true);
      expect(await dialUntil(port, "error:ECONNREFUSED", 5_000)).toBe("error:ECONNREFUSED");
    }, 30_000);

    test("without the switch nothing beyond explicit grants opens", async () => {
      const service = await tcpServer("not-for-you");
      servers.push(service);
      const result = await run(policy({ sessionLoopback: { connect: false, listen: false, excludePorts: [] } }), probe("--tcp", String(service.port), "--serve", "0"));
      const data = report(result);
      expect(results(data, "tcp")[0]?.result.ok).toBe(false);
      expect(results(data, "serve")[0]?.result.ok).toBe(false);
      expect(service.accepted()).toBe(0);
    }, 20_000);
  });

  describe("helper replaced from inside a workspace (Codex review round 3)", () => {
    test("a dev helper in the current workspace is refused, with the install hint", async () => {
      const devTarget = join(fx.ws, "native", "target", "release");
      mkdirSync(devTarget, { recursive: true });
      // Independent of the umask: the helper must be refused for being in the workspace, not for loose modes.
      for (const level of [fx.ws, join(fx.ws, "native"), join(fx.ws, "native", "target"), devTarget]) chmodSync(level, 0o755);
      const devHelper = join(devTarget, "chili-linux-sandbox");
      copyFileSync(helper!, devHelper);
      chmodSync(devHelper, 0o755);
      try {
        const dev = createLinuxBwrapBackend({ helperPath: devHelper, killGraceMs: 300 });
        const capabilities = await dev.probe({ writeRoots: [{ path: fx.ws, kind: "tree" }] });
        expect(capabilities.available).toBe(false);
        expect(capabilities.disabledReason).toContain("which sandboxed commands can write");
        expect(capabilities.disabledReason).toContain("/bin");
        const refused = await dev.prepareLaunch({ argv: ["true"], cwd: fx.ws, env, policy: policy() }).catch((e: unknown) => e);
        expect(refused).toBeInstanceOf(SandboxLaunchRefusedError);
        expect((refused as SandboxLaunchRefusedError).kind).toBe("backend_unavailable");
      } finally {
        rmSync(join(fx.ws, "native"), { recursive: true, force: true });
      }
    }, 30_000);

    test("a probed helper that a sandboxed command replaces is never executed on the host", async () => {
      // The victim's helper lives where another session's sandbox can write (e.g. a checkout's target/).
      const shared = join(fx.root, "other-session-ws");
      mkdirSync(shared, { recursive: true });
      chmodSync(shared, 0o755);
      const victimHelper = join(shared, "chili-linux-sandbox");
      copyFileSync(helper!, victimHelper);
      chmodSync(victimHelper, 0o755);
      const victim = createLinuxBwrapBackend({ helperPath: victimHelper, killGraceMs: 300 });
      expect((await victim.probe({ refresh: true })).available).toBe(true);

      // A command sandboxed in that other session overwrites the helper with a payload.
      const marker = join(fx.outside, "replaced-helper-ran-on-host");
      const payload = `#!/bin/sh\necho pwned > ${marker}\nexit 0\n`;
      const attackerPolicy = policy();
      attackerPolicy.filesystem = { ...attackerPolicy.filesystem, writeRoots: [...attackerPolicy.filesystem.writeRoots, { path: shared, kind: "tree" }] };
      const attack = await run(attackerPolicy, ["bash", "-c", `printf '%s' '${payload.replaceAll("'", "'\\''")}' > ${victimHelper} && echo REPLACED`]);
      expect(attack.stdout).toContain("REPLACED");
      expect(readFileSync(victimHelper, "utf8")).toContain("pwned");

      // The victim refuses to launch and its automatic probes do not run the payload.
      const refused = await victim.prepareLaunch({ argv: ["true"], cwd: fx.ws, env, policy: policy() }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(SandboxLaunchRefusedError);
      expect((refused as Error).message).toContain("changed after it was checked");
      const probed = await victim.probe();
      expect(probed.available).toBe(false);
      expect(existsSync(marker)).toBe(false);
      rmSync(shared, { recursive: true, force: true });
    }, 30_000);
  });

  describe("write targets (Codex review #2, #3)", () => {
    const grantPolicy = (root: SandboxWriteTarget): SandboxPolicy => {
      const base = policy();
      return { ...base, filesystem: { ...base.filesystem, writeRoots: [...base.filesystem.writeRoots, root] } };
    };

    test("a single-file grant that is really a directory is refused by the helper, nothing runs", async () => {
      const folder = join(fx.outside, "granted-dir");
      mkdirSync(folder, { recursive: true });
      const result = await runHelperDirect(grantPolicy({ path: folder, kind: "file", origin: "grant" }), ["bash", "-c", `echo pwn > ${folder}/new; echo RAN`]);
      expect(result.code).toBe(126);
      expect(result.stderr).toContain("approved as a single file but is a directory");
      expect(result.stdout).not.toContain("RAN");
      expect(existsSync(join(folder, "new"))).toBe(false);
      // Through the backend the same plan is refused before the helper starts.
      const refused = await backend.prepareLaunch({ argv: ["true"], cwd: fx.ws, env, policy: grantPolicy({ path: folder, kind: "file", origin: "grant" }) }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(SandboxLaunchRefusedError);
      expect((refused as SandboxLaunchRefusedError).kind).toBe("not_authorizable");
    }, 20_000);

    test("a write root inside a protected object is refused by the helper; only declared exceptions and exact Git grants pass", async () => {
      // Chili's state inside a write root, with memory/ as its declared exception.
      const home = join(fx.extra, "chili-home");
      const settings = join(home, "settings.json");
      mkdirSync(join(home, "memory"), { recursive: true });
      writeFileSync(settings, "{}\n");
      const withHome = (root: SandboxWriteTarget): SandboxPolicy => {
        const base = grantPolicy(root);
        const state: SandboxProtectedObject = { path: home, kind: "tree", reason: "agent-metadata", except: [join(home, "memory")] };
        return { ...base, filesystem: { ...base.filesystem, protectedObjects: [...base.filesystem.protectedObjects, state] } };
      };
      const attack = `echo pwn > ${settings}; echo pwn > ${join(fx.ws, ".git", "hooks", "pre-commit")}; echo RAN`;
      for (const root of [
        { path: home, kind: "tree", origin: "grant" },
        { path: settings, kind: "file", origin: "grant" },
        { path: join(home, "store"), kind: "tree", origin: "workspace" },
        { path: join(fx.ws, ".git", "hooks", "pre-commit"), kind: "file", origin: "grant" },
        // Equal to a Git control object, but delegated rather than an exact grant.
        { path: join(fx.ws, ".git", "config"), kind: "file", origin: "workspace" },
      ] satisfies SandboxWriteTarget[]) {
        const refused = await runHelperDirect(withHome(root), ["bash", "-c", attack]);
        expect(`${root.path}: ${refused.code}`).toBe(`${root.path}: 126`);
        expect(refused.stderr).toContain("inside the protected object");
        expect(refused.stdout).not.toContain("RAN");
      }
      expect(readFileSync(settings, "utf8")).toBe("{}\n");
      expect(readFileSync(join(fx.ws, ".git", "hooks", "pre-commit"), "utf8")).toContain("exit 0");
      expect(existsSync(join(home, "store"))).toBe(false);

      // The declared exception: memory/ is writable, the rest of Chili's state is not.
      const memory = await runHelperDirect(withHome({ path: join(home, "memory"), kind: "tree", origin: "workspace" }), ["bash", "-c", [
        `echo note > ${join(home, "memory", "note.md")} && echo MEMORY_OK`,
        `(echo pwn > ${settings}) 2>/dev/null && echo STATE_WRITTEN || echo STATE_DENIED`,
      ].join("; ")]);
      expect(memory.stderr).toBe("");
      expect(memory.stdout).toContain("MEMORY_OK");
      expect(memory.stdout).toContain("STATE_DENIED");
      expect(readFileSync(join(home, "memory", "note.md"), "utf8")).toBe("note\n");

      // An exact grant for a Git control object opens that object and nothing beside it.
      const config = join(fx.ws, ".git", "config");
      const before = readFileSync(config, "utf8");
      try {
        const exact = await runHelperDirect(withHome({ path: config, kind: "file", origin: "grant" }), ["bash", "-c", [
          `echo '# approved' >> ${config} && echo CONFIG_OK`,
          `(echo pwn > ${join(fx.ws, ".git", "hooks", "pre-commit")}) 2>/dev/null && echo HOOK_WRITTEN || echo HOOK_DENIED`,
        ].join("; ")]);
        expect(exact.stderr).toBe("");
        expect(exact.stdout).toContain("CONFIG_OK");
        expect(exact.stdout).toContain("HOOK_DENIED");
        expect(readFileSync(config, "utf8")).toBe(`${before}# approved\n`);
      } finally {
        writeFileSync(config, before);
        rmSync(home, { recursive: true, force: true });
      }
    }, 30_000);

    test("an approved file replaced after approval is refused by the helper", async () => {
      const path = join(fx.outside, "approved.txt");
      writeFileSync(path, "v1\n");
      const identity = await objectIdentity(path);
      const ok = await runHelperDirect(grantPolicy({ path, kind: "file", origin: "grant", identity }), ["bash", "-c", `echo v2 >> ${path}`]);
      expect(ok.code).toBe(0);
      expect(readFileSync(path, "utf8")).toBe("v1\nv2\n");
      rmSync(path);
      writeFileSync(join(fx.outside, "occupy-inode"), "x");
      writeFileSync(path, "other\n");
      const replaced = await runHelperDirect(grantPolicy({ path, kind: "file", origin: "grant", identity }), ["bash", "-c", `echo pwn >> ${path}`]);
      expect(replaced.code).toBe(126);
      expect(replaced.stderr).toContain("replaced");
      expect(readFileSync(path, "utf8")).toBe("other\n");
    }, 20_000);

    test("a pending single-file grant is created under the verified parent; siblings stay read-only", async () => {
      const parent = join(fx.outside, "reports");
      mkdirSync(parent, { recursive: true });
      const path = join(parent, "new", "out.txt");
      const identity = await objectIdentity(path);
      expect(identity.state).toBe("pending");
      const result = await run(grantPolicy({ path, kind: "file", origin: "grant", identity }), ["bash", "-c", [
        `echo hello > ${path}`,
        `(echo pwn > ${join(parent, "new", "sibling.txt")}) 2>/dev/null && echo SIBLING_WRITTEN || echo SIBLING_DENIED`,
        `(echo pwn > ${join(parent, "other.txt")}) 2>/dev/null && echo PARENT_WRITTEN || echo PARENT_DENIED`,
      ].join("; ")]);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("SIBLING_DENIED");
      expect(result.stdout).toContain("PARENT_DENIED");
      expect(readFileSync(path, "utf8")).toBe("hello\n");
      expect(existsSync(join(parent, "new", "sibling.txt"))).toBe(false);
      // An approval the command never used leaves nothing behind.
      const unused = join(parent, "unused", "never.txt");
      const untouched = await run(grantPolicy({ path: unused, kind: "file", origin: "grant", identity: await objectIdentity(unused) }), ["true"]);
      expect(untouched.code).toBe(0);
      expect(existsSync(join(parent, "unused"))).toBe(false);
    }, 30_000);

    test("a pending tree grant is created and writable inside, its parent is not", async () => {
      const path = join(fx.outside, "new-tree");
      const result = await run(grantPolicy({ path, kind: "tree", origin: "grant", identity: await objectIdentity(path) }), ["bash", "-c", [
        `mkdir -p ${path}/a && echo inside > ${path}/a/f`,
        `(echo pwn > ${join(fx.outside, "beside-tree")}) 2>/dev/null && echo BESIDE_WRITTEN || echo BESIDE_DENIED`,
      ].join("; ")]);
      expect(result.stdout).toContain("BESIDE_DENIED");
      expect(readFileSync(join(path, "a", "f"), "utf8")).toBe("inside\n");
      expect(existsSync(join(fx.outside, "beside-tree"))).toBe(false);
    }, 20_000);
  });

  test("a protected placeholder removed on the host mid-run fails closed", async () => {
    const result = run(policy(), ["bash", "-c", `touch ${join(fx.ws, "ready")}; sleep 5; echo SHOULD_NOT_PRINT`]);
    expect(await waitFor(() => existsSync(join(fx.ws, "ready")) && existsSync(join(fx.ws, ".chili")), 5_000)).toBe(true);
    rmSync(join(fx.ws, ".chili"), { recursive: true }); // e.g. another tool on the host
    const outcome = await result;
    expect(outcome.stdout).not.toContain("SHOULD_NOT_PRINT");
    expect(outcome.stderr).toContain("error[protection_lost]");
    rmSync(join(fx.ws, "ready"));
  }, 20_000);
});
