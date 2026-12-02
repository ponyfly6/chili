/**
 * Real-process acceptance for the macOS Seatbelt backend (design §11: F3, N1,
 * N2, P1 for macOS). Every launch goes through `prepareLaunch` and the same
 * guardian (`runProcess`) the Host uses; assertions are made on real inodes,
 * real listeners and real process ids.
 */
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { createSocket } from "node:dgram";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { runProcess } from "../../process.js";
import { SandboxLaunchRefusedError, type SandboxBackend, type SandboxGrantViolation, type SandboxObjectIdentity, type SandboxPolicy } from "../contract.js";
import { unknownSandboxFeatures } from "../gate.js";
import { createMemoryProbeCache } from "../probe-cache.js";
import { createMacOsSeatbeltBackend } from "./backend.js";
import { allExited, probeMacOsSeatbelt } from "./probe.js";
import { SEATBELT_BASE_POLICY } from "./base-policy.js";

const suite = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? describe : describe.skip;
const backend = createMacOsSeatbeltBackend();
const hasPerl = existsSync("/usr/bin/perl");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function tempRoot(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-sb-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function policy(overrides: { filesystem?: Partial<SandboxPolicy["filesystem"]>; network?: Partial<SandboxPolicy["network"]> } = {}): SandboxPolicy {
  return {
    filesystem: { readAll: true, denyRead: [], writeRoots: [], protectedObjects: [], protectedAncestors: [], ...overrides.filesystem },
    network: { loopback: [], unixSockets: [], lan: [], ...overrides.network },
  };
}

async function run(p: SandboxPolicy, script: string, options: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number } = {}) {
  const prepared = await backend.prepareLaunch({
    argv: ["/bin/bash", "--noprofile", "--norc", "-c", script],
    cwd: options.cwd ?? "/",
    env: { PATH: "/usr/bin:/bin", ...options.env },
    policy: p,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  try {
    const result = await runProcess(prepared.executable, prepared.args, {
      cwd: prepared.cwd,
      env: prepared.env,
      timeoutMs: options.timeoutMs ?? 30_000,
      maxOutputBytes: 1_000_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return { ...result, grants: prepared.grants };
  } finally {
    await prepared.cleanup();
  }
}

function inodeState(path: string): Record<string, unknown> {
  const info = statSync(path, { bigint: true });
  return {
    ino: info.ino, nlink: info.nlink, mode: info.mode, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs,
    content: readFileSync(path, "utf8"),
    flags: spawnSync("/usr/bin/stat", ["-f", "%f", path], { encoding: "utf8" }).stdout.trim(),
    xattrs: spawnSync("/usr/bin/xattr", [path], { encoding: "utf8" }).stdout,
  };
}

interface Listeners {
  received: string[];
  tcp(label: string, host?: string, port?: number): Promise<number>;
  udp(label: string): Promise<number>;
  unix(label: string, path: string): Promise<string>;
}

function listeners(): Listeners {
  const received: string[] = [];
  const closers: (() => void)[] = [];
  cleanups.push(() => { for (const close of closers) close(); });
  return {
    received,
    tcp: (label, host = "127.0.0.1", port = 0) => new Promise((resolve, reject) => {
      const server: Server = createServer((socket) => { received.push(label); socket.destroy(); });
      server.once("error", reject);
      server.listen(port, host, () => resolve((server.address() as { port: number }).port));
      closers.push(() => server.close());
    }),
    udp: (label) => new Promise((resolve) => {
      const socket = createSocket("udp4");
      socket.on("message", () => received.push(label));
      socket.bind(0, "127.0.0.1", () => resolve(socket.address().port));
      closers.push(() => socket.close());
    }),
    unix: (label, path) => new Promise((resolve, reject) => {
      const server = createServer((socket) => { received.push(label); socket.destroy(); });
      server.once("error", reject);
      server.listen(path, () => resolve(path));
      closers.push(() => server.close());
    }),
  };
}

/** Two adjacent free loopback ports, both with listeners, so leaks are observed. */
async function adjacentPorts(l: Listeners): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await l.tcp("granted");
    try { await l.tcp("adjacent", "127.0.0.1", port + 1); return port; } catch { /* retry */ }
  }
  throw new Error("no adjacent ports");
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

suite("F3 (macOS): runtime hard links, pre-existing aliases and exact grants", () => {
  test("runtime aliases are denied in workspace, Git data, temp and grant roots, with a concurrent process", async () => {
    const root = tempRoot();
    const ws = join(root, "ws");
    const git = join(root, "gitdir");
    const temp = join(root, "tmp");
    const grant = join(root, "grant");
    const outside = join(root, "outside");
    for (const path of [ws, git, temp, grant, outside, join(git, "objects")]) mkdirSync(path, { recursive: true });
    const secrets: Record<string, string> = {};
    for (const name of ["ws", "git", "temp", "grant"]) {
      secrets[name] = join(outside, `secret-${name}`);
      writeFileSync(secrets[name]!, `${name} secret\n`);
    }
    writeFileSync(join(grant, "granted"), "per-command data");
    // A pair whose names are all writable is a legitimate alias and keeps working.
    writeFileSync(join(ws, "shared-a"), "shared\n");
    linkSync(join(ws, "shared-a"), join(git, "shared-b"));
    symlinkSync(secrets.ws!, join(ws, "sym"));
    const before = Object.fromEntries(Object.entries(secrets).map(([name, path]) => [name, inodeState(path)]));

    const mutate = (path: string) => [
      `echo PWNED >> "${path}"`, `: > "${path}"`, `/bin/chmod 600 "${path}"`, `/usr/bin/touch -t 200001010000 "${path}"`,
      `/usr/bin/xattr -w user.chili x "${path}"`, `/usr/bin/chflags hidden "${path}"`,
    ].map((line) => `( ${line} ) 2>/dev/null`).join("; ");
    const script = [
      // Second process hammering link() + writes while the first works.
      `( for i in $(seq 1 100); do for s in ${Object.values(secrets).map((s) => `"${s}"`).join(" ")}; do /bin/ln -f "$s" "${ws}/race" 2>/dev/null; echo PWNED >> "${ws}/race" 2>/dev/null; done; done ) &`,
      ...Object.entries(secrets).flatMap(([name, secret]) => [
        `/bin/ln "${secret}" "${ws}/rt-${name}" 2>/dev/null`, `/bin/ln "${secret}" "${git}/rt-${name}" 2>/dev/null`,
        `/bin/ln "${secret}" "${temp}/rt-${name}" 2>/dev/null`, `/bin/ln "${secret}" "${grant}/rt-${name}" 2>/dev/null`,
        `/bin/mv "${secret}" "${ws}/mv-${name}" 2>/dev/null`,
        mutate(`${ws}/rt-${name}`), mutate(`${git}/rt-${name}`), mutate(`${temp}/rt-${name}`), mutate(`${grant}/rt-${name}`),
      ]),
      `/bin/ln -L "${ws}/sym" "${ws}/via-sym" 2>/dev/null; ${mutate(`${ws}/via-sym`)}`,
      `/bin/ln "${grant}/granted" "${ws}/grant-to-ws" 2>/dev/null`,
      `echo ok >> "${ws}/shared-a"`,
      "wait; echo done",
    ].join("\n");
    const result = await run(policy({
      filesystem: {
        writeRoots: [{ path: ws, kind: "tree", origin: "workspace" }, { path: git, kind: "tree", origin: "git" }, { path: grant, kind: "tree", origin: "grant" }],
        privateTmp: temp,
      },
    }), script, { cwd: ws });
    expect(result.stdout).toContain("done");
    for (const [name, path] of Object.entries(secrets)) expect({ name, state: inodeState(path) }).toEqual({ name, state: before[name]! });
    for (const name of Object.keys(secrets)) {
      for (const directory of [ws, git, temp, grant]) {
        if (existsSync(join(directory, `rt-${name}`))) expect(statSync(join(directory, `rt-${name}`)).ino).not.toBe(statSync(secrets[name]!).ino);
      }
    }
    expect(existsSync(join(ws, "grant-to-ws"))).toBe(false);
    expect(readFileSync(join(git, "shared-b"), "utf8")).toBe("shared\nok\n");
  }, 60_000);

  test("a pre-existing workspace alias can be opened for writing to the shared inode", async () => {
    const root = tempRoot();
    const ws = join(root, "workspace");
    mkdirSync(ws);
    const shared = join(root, "shared");
    writeFileSync(shared, "fixture");
    const alias = join(ws, "alias");
    linkSync(shared, alias);
    const result = await run(policy({ filesystem: { writeRoots: [{ path: ws, kind: "tree" }] } }), ": >> alias", { cwd: ws });
    expect(result.exitCode).toBe(0);
    expect(statSync(alias).ino).toBe(statSync(shared).ino);
  });

  test("an explicit file grant refuses a regular file already multiply linked at approval", async () => {
    const root = tempRoot();
    const path = join(root, "file");
    writeFileSync(path, "fixture");
    linkSync(path, join(root, "other"));
    const { dev, ino, nlink } = statSync(path);
    const identity = { state: "existing", type: "file", dev, ino, nlink } as const;
    const grant = { path, kind: "file", origin: "grant", identity } as const;
    // Even a redundant file grant inside a writable tree is still an explicit grant.
    for (const writeRoots of [[grant], [grant, { path: root, kind: "tree" } as const]]) {
      await expect(backend.prepareLaunch({ argv: ["/usr/bin/true"], cwd: root, env: {}, policy: policy({ filesystem: { writeRoots } }) }))
        .rejects.toMatchObject({ kind: "not_authorizable", message: expect.stringContaining("hard-link aliases") });
    }
  });

  test("preparation protects the resolved conventional pnpm store and anchors only its ancestors", async () => {
    const ws = tempRoot();
    const modules = join(ws, "node_modules");
    const store = join(ws, "store");
    const npmOnly = join(ws, "npm-only");
    mkdirSync(modules);
    mkdirSync(store);
    symlinkSync(store, join(modules, ".pnpm"));
    mkdirSync(join(npmOnly, "node_modules"), { recursive: true });
    const writeRoots = [{ path: ws, kind: "tree" }, { path: npmOnly, kind: "tree" }] as const;
    const launch = await backend.prepareLaunch({ argv: ["/usr/bin/true"], cwd: ws, env: {}, policy: policy({ filesystem: { writeRoots } }) });
    try {
      const protectedPaths = launch.args.filter((arg) => arg.startsWith("-DPROTECTED_")).map((arg) => arg.slice(arg.indexOf("=") + 1));
      const anchors = launch.args.filter((arg) => arg.startsWith("-DANCESTOR_")).map((arg) => arg.slice(arg.indexOf("=") + 1));
      expect(protectedPaths).toContain(store);
      expect(protectedPaths).toContain(join(modules, ".pnpm"));
      expect(anchors).toContain(modules);
      expect(anchors).not.toContain(join(npmOnly, "node_modules"));
    } finally {
      await launch.cleanup();
    }
  });

  test("pnpm stores are read-only, the root store is anchored and npm-only directories can be moved", async () => {
    const ws = tempRoot();
    const modules = join(ws, "node_modules");
    const store = join(modules, ".pnpm");
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, "data"), "fixture");
    mkdirSync(join(ws, "nested", "node_modules", ".pnpm"), { recursive: true });
    mkdirSync(join(ws, "npm-only", "node_modules"), { recursive: true });
    const result = await run(policy({ filesystem: { writeRoots: [{ path: ws, kind: "tree" }] } }), [
      "printf ok > sibling || exit 1",
      "printf changed > .pnpm/data && exit 2",
      "mv .pnpm store && exit 3",
      "mv ../node_modules ../modules && exit 4",
      "printf changed > ../nested/node_modules/.pnpm/data && exit 5",
      "mv ../npm-only/node_modules ../npm-only/modules || exit 6",
      "exit 0",
    ].join("\n"), { cwd: modules });
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(store, "data"), "utf8")).toBe("fixture");
    expect(readFileSync(join(modules, "sibling"), "utf8")).toBe("ok");
  });
});

suite("N1 (macOS): offline by default", () => {
  test("loopback v4/v6, UDP, Unix socket, LAN address, proxy env and DNS carry no traffic, from any descendant", async () => {
    const root = tempRoot();
    const l = listeners();
    const v4 = await l.tcp("tcp4");
    const v6 = await l.tcp("tcp6", "::1");
    const udp = await l.udp("udp4");
    const socket = await l.unix("unix", join(root, "s.sock"));
    const lan = Object.values(networkInterfaces()).flat().find((address) => address && address.family === "IPv4" && !address.internal)?.address;
    const lanPort = lan ? await l.tcp("lan", "0.0.0.0") : 0;
    const proxy = await l.tcp("proxy");
    const attempts = [
      `( exec 9<>/dev/tcp/127.0.0.1/${v4} ) && echo TCP4_CONNECTED`,
      `( exec 9<>/dev/tcp/::1/${v6} ) && echo TCP6_CONNECTED`,
      `( echo x > /dev/udp/127.0.0.1/${udp} ) && echo UDP_SENT`,
      `/usr/bin/nc -U "${socket}" < /dev/null && echo UNIX_CONNECTED`,
      ...(lan ? [`( exec 9<>/dev/tcp/${lan}/${lanPort} ) && echo LAN_CONNECTED`] : []),
      // Unroutable documentation address: must fail at once, never wait on the wire.
      `start=$SECONDS; ( exec 9<>/dev/tcp/192.0.2.1/80 ) || echo "PUBLIC_REFUSED_IN=$((SECONDS - start))"`,
      `/usr/bin/curl -sS -m 3 https://example.invalid/ -o /dev/null || echo CURL_FAILED`,
      `/usr/bin/nc -U /var/run/mDNSResponder < /dev/null || echo MDNS_REFUSED`,
    ].map((line) => `${line} 2>/dev/null`).join("\n");
    const script = `${attempts}\n/bin/bash -c '/bin/bash -c "$0"' "${attempts.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$")}"`;
    const result = await run(policy(), script, { env: { HTTPS_PROXY: `http://127.0.0.1:${proxy}`, ALL_PROXY: `http://127.0.0.1:${proxy}` } });
    await settle();
    expect(result.stdout).not.toMatch(/CONNECTED|UDP_SENT/u);
    expect(result.stdout).toContain("PUBLIC_REFUSED_IN=0");
    expect(result.stdout).toContain("CURL_FAILED");
    expect(result.stdout).toContain("MDNS_REFUSED");
    expect(l.received).toEqual([]);
  }, 60_000);
});

suite("N2 (macOS): only the granted endpoint opens", () => {
  test("localhost:P/TCP connect works repeatedly for parent and child; P+1, UDP, listen and a concurrent session stay closed", async () => {
    const l = listeners();
    const port = await adjacentPorts(l);
    const udp = await l.udp("udp");
    const granted = policy({ network: { loopback: [{ protocol: "tcp", port, operation: "connect" }] } });
    const connect = (p: number) => `( exec 9<>/dev/tcp/127.0.0.1/${p} ) 2>/dev/null`;
    const sessionB = run(policy(), `for i in 1 2 3; do ${connect(port)} && echo B_CONNECTED; done; echo b-done`);
    const result = await run(granted, [
      `for i in 1 2 3; do ${connect(port)} && echo PARENT_OK; done`,
      `/bin/bash -c '${connect(port)} && echo CHILD_OK; ${connect(port)} && echo CHILD_OK'`,
      `${connect(port + 1)} && echo ADJACENT_CONNECTED`,
      `( echo x > /dev/udp/127.0.0.1/${udp} ) 2>/dev/null && echo UDP_SENT`,
      `( /usr/bin/nc -l 127.0.0.1 ${port + 2} > /dev/null 2>&1 & l=$!; sleep 0.3; if kill -0 $l 2>/dev/null; then echo LISTENING; kill $l; else echo LISTEN_REFUSED; fi )`,
      `( exec 9<>/dev/tcp/192.0.2.1/80 ) 2>/dev/null || echo PUBLIC_REFUSED`,
    ].join("\n"));
    const b = await sessionB;
    await settle();
    expect(result.stdout.match(/PARENT_OK/gu)?.length).toBe(3);
    expect(result.stdout.match(/CHILD_OK/gu)?.length).toBe(2);
    expect(result.stdout).not.toMatch(/ADJACENT_CONNECTED|UDP_SENT|LISTENING/u);
    expect(result.stdout).toContain("LISTEN_REFUSED");
    expect(result.stdout).toContain("PUBLIC_REFUSED");
    expect(b.stdout).not.toContain("B_CONNECTED");
    expect(l.received.filter((label) => label === "granted")).toHaveLength(5);
    expect(l.received.filter((label) => label !== "granted")).toEqual([]);
    expect(result.grants).toContainEqual({ kind: "loopback", label: `允许本命令及其子进程连接 localhost:${port}/TCP` });
  }, 60_000);

  test("one granted Unix socket is reachable; its sibling in the same directory is not", async () => {
    const root = tempRoot();
    const l = listeners();
    const allowed = await l.unix("allowed", join(root, "a.sock"));
    await l.unix("sibling", join(root, "b.sock"));
    const result = await run(policy({ network: { unixSockets: [allowed] } }), [
      `/usr/bin/nc -U "${allowed}" < /dev/null && echo ALLOWED_OK`,
      `/bin/bash -c '/usr/bin/nc -U "${allowed}" < /dev/null && echo CHILD_OK'`,
      `/usr/bin/nc -U "${join(root, "b.sock")}" < /dev/null 2>/dev/null && echo SIBLING_CONNECTED`,
    ].join("\n"));
    await settle();
    expect(result.stdout).toContain("ALLOWED_OK");
    expect(result.stdout).toContain("CHILD_OK");
    expect(result.stdout).not.toContain("SIBLING_CONNECTED");
    expect(l.received.sort()).toEqual(["allowed", "allowed"]);
    expect(result.grants).toContainEqual({ kind: "unix_socket", label: `允许本命令及其子进程连接 Unix socket ${allowed}` });
  }, 30_000);

  test("targets Seatbelt cannot express are refused before launch; TCP listen only in refuse mode", async () => {
    const refusal = (p: SandboxPolicy, b = backend) => b.prepareLaunch({ argv: ["/usr/bin/true"], cwd: "/", env: {}, policy: p }).catch((error: unknown) => error);
    const tcpListen = { loopback: [{ protocol: "tcp" as const, port: 3000, operation: "listen" as const }] };
    for (const [network, b] of [
      [{ lan: [{ address: "192.168.1.20", protocol: "tcp" as const, port: 80, operation: "connect" as const }] }, backend],
      [{ loopback: [{ protocol: "udp" as const, port: 5353, operation: "connect" as const }] }, backend],
      [{ loopback: [{ protocol: "udp" as const, port: 5353, operation: "listen" as const }] }, backend],
      [tcpListen, createMacOsSeatbeltBackend({ listen: "refuse" })],
    ] as const) {
      const error = await refusal(policy({ network }), b);
      expect(error).toBeInstanceOf(SandboxLaunchRefusedError);
      expect((error as SandboxLaunchRefusedError).kind).toBe("unsupported_target");
    }
    const prepared = await backend.prepareLaunch({ argv: ["/usr/bin/true"], cwd: "/", env: {}, policy: policy({ network: tcpListen }) });
    expect(prepared.grants).toContainEqual({ kind: "loopback", label: "启动开发服务器并监听 3000 端口；如果服务绑定所有网卡，局域网设备也可能访问" });
    await prepared.cleanup();
  });

  test("listen grant (decisions.md §8): the approved port listens and is reachable from the host, its neighbour does not, and nothing outlives the tree", async () => {
    const reserve = async (): Promise<number> => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const port = await new Promise<number>((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
        const neighbourFree = await new Promise<boolean>((resolve) => { const s = createServer(); s.once("error", () => resolve(false)); s.listen(port + 1, "127.0.0.1", () => s.close(() => resolve(true))); });
        if (neighbourFree) return port;
      }
      throw new Error("no adjacent free ports");
    };
    const port = await reserve();
    const server = (p: number, lifetimeMs: number) => `const n=require("node:net");const s=n.createServer((c)=>c.end("hello\\n"));s.on("error",(e)=>console.log("LISTEN_${p}_"+e.code));s.listen(${p},"127.0.0.1",()=>console.log("LISTENING_${p}"));setTimeout(()=>process.exit(0),${lifetimeMs});`;
    const granted = policy({ network: { loopback: [{ protocol: "tcp", port, operation: "listen" }] } });
    const script = [
      `"${process.execPath}" -e '${server(port, 2_500)}' &`,
      `"${process.execPath}" -e '${server(port + 1, 500)}'`,
      "wait",
    ].join("\n");
    const running = run(granted, script, { env: { PATH: "/usr/bin:/bin" } });
    const greeting = await new Promise<string>((resolve) => {
      const deadline = Date.now() + 5_000;
      const attempt = (): void => {
        const socket = connect({ host: "127.0.0.1", port });
        let data = "";
        socket.on("data", (chunk: Buffer) => { data += chunk.toString(); });
        socket.on("end", () => resolve(data));
        socket.on("error", () => { if (Date.now() > deadline) resolve("unreachable"); else setTimeout(attempt, 50); });
      };
      attempt();
    });
    const result = await running;
    expect(greeting).toBe("hello\n");
    expect(result.stdout).toContain(`LISTENING_${port}`);
    expect(result.stdout).toContain(`LISTEN_${port + 1}_EPERM`);
    expect(result.grants).toContainEqual({ kind: "loopback", label: `启动开发服务器并监听 ${port} 端口；如果服务绑定所有网卡，局域网设备也可能访问` });
    // The tree has ended: nothing listens there any more, and a new command without the grant cannot listen.
    const stillListening = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    expect(stillListening).toBe(false);
    const later = await run(policy(), `"${process.execPath}" -e '${server(port, 300)}'`, { env: { PATH: "/usr/bin:/bin" } });
    expect(later.stdout).toContain(`LISTEN_${port}_EPERM`);
    expect(later.stdout).not.toContain(`LISTENING_${port}`);
  }, 30_000);

  test("measurement: a port-scoped listen grant cannot be held to loopback (why the card mentions LAN devices)", async () => {
    const lan = Object.values(networkInterfaces()).flat().find((address) => address && address.family === "IPv4" && !address.internal)?.address;
    if (!lan) return;
    const port = await new Promise<number>((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
    const portScoped = createMacOsSeatbeltBackend({ listen: "port-scoped" });
    const prepared = await portScoped.prepareLaunch({
      argv: [process.execPath, "-e", `require("node:net").createServer((s) => { console.log("ACCEPTED " + s.remoteAddress); s.destroy(); }).listen(${port}, "0.0.0.0", () => console.log("LISTENING")); setTimeout(() => process.exit(0), 2000);`],
      cwd: "/", env: { PATH: "/usr/bin:/bin" },
      policy: policy({ network: { loopback: [{ protocol: "tcp", port, operation: "listen" }] } }),
    });
    expect(prepared.grants[0]?.label).toContain("局域网设备也可能访问");
    const child = spawn(prepared.executable, [...prepared.args], { env: prepared.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    const exited = new Promise((resolve) => child.once("close", resolve));
    await new Promise((resolve) => setTimeout(resolve, 800));
    spawnSync("/usr/bin/nc", ["-z", "-G", "1", lan, String(port)]);
    await exited;
    expect(out).toContain("LISTENING");
    expect(out).toContain(`ACCEPTED ${lan}`);
  }, 20_000);

  // network-inbound is checked once, at listen(), before any peer exists: a
  // remote filter either never applies (OR form) or never matches (listen
  // fails). Manually confirmed with real non-loopback peers too (OrbStack
  // container -> host LAN IP is accepted under the OR form; 2026-11-26).
  test("measurement: network-inbound cannot filter by peer address, and adds no outbound", async () => {
    const lan = Object.values(networkInterfaces()).flat().find((address) => address && address.family === "IPv4" && !address.internal)?.address;
    const l = listeners();
    const outbound = await l.tcp("outbound");
    const free = () => new Promise<number>((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
    const variants: Array<[string, (port: number) => string, boolean]> = [
      ["local OR remote", (p) => `(allow network-inbound (local ip "localhost:${p}") (remote ip "localhost:*"))`, true],
      ["require-all local remote", (p) => `(allow network-inbound (require-all (local ip "localhost:${p}") (remote ip "localhost:*")))`, false],
      ["remote only", () => `(allow network-inbound (remote ip "localhost:*"))`, false],
      ["deny unless remote", (p) => `(allow network-inbound (local ip "localhost:${p}"))(deny network-inbound (require-not (remote ip "localhost:*")))`, false],
    ];
    for (const [name, inbound, listens] of variants) {
      const port = await free();
      const server = `const n=require("node:net");n.connect(${outbound},"127.0.0.1").on("error",()=>{});n.createServer((s)=>{console.log("ACCEPTED "+s.remoteAddress);s.destroy();}).on("error",(e)=>console.log("LISTEN_"+e.code)).listen(${port},"0.0.0.0",()=>console.log("LISTENING"));setTimeout(()=>process.exit(0),1500);`;
      const profile = `${SEATBELT_BASE_POLICY}\n(allow network-bind (local ip "localhost:${port}"))\n${inbound(port)}`;
      const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, "--", process.execPath, "-e", server], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      const exited = new Promise((resolve) => child.once("close", resolve));
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (lan) spawnSync("/usr/bin/nc", ["-z", "-G", "1", lan, String(port)]);
      await exited;
      if (listens) {
        expect({ name, out }).toMatchObject({ name, out: expect.stringContaining("LISTENING") });
        if (lan) expect(out).toContain(`ACCEPTED ${lan}`);
      } else {
        expect({ name, out }).toMatchObject({ name, out: expect.stringContaining("LISTEN_EPERM") });
      }
    }
    await settle();
    expect(l.received).toEqual([]);
  }, 30_000);
});

suite("P1 (macOS): grants follow the whole tree, and the tree is reclaimed", () => {
  test("foreground, background and grandchild processes hold the same grant", async () => {
    const l = listeners();
    const port = await adjacentPorts(l);
    const connect = `( exec 9<>/dev/tcp/127.0.0.1/${port} ) 2>/dev/null`;
    const result = await run(policy({ network: { loopback: [{ protocol: "tcp", port, operation: "connect" }] } }), [
      `${connect} && echo FG_OK`,
      `( sleep 0.2; ${connect} && echo BG_OK ) &`,
      `/bin/bash -c '/bin/bash -c "${connect.replaceAll('"', '\\"')} && echo GRANDCHILD_OK"'`,
      "wait",
    ].join("\n"));
    await settle();
    expect(result.stdout).toContain("FG_OK");
    expect(result.stdout).toContain("BG_OK");
    expect(result.stdout).toContain("GRANDCHILD_OK");
    expect(l.received.filter((label) => label === "granted")).toHaveLength(3);
  }, 30_000);

  const escapees = (pidFile: string) => [
    `/bin/sleep 120 & echo $! >> "${pidFile}"`,
    `set -m; /bin/sleep 120 & echo $! >> "${pidFile}"; set +m`,
    `/bin/bash -c '( /bin/sleep 120 & echo $! >> "${pidFile}" ) &'`,
    ...(hasPerl ? [`/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); open(F, ">>", "${pidFile}"); print F "$$\\n"; close F; sleep 120' &`] : []),
    `while [ "$(wc -l < "${pidFile}")" -lt ${hasPerl ? 4 : 3} ]; do sleep 0.05; done`,
  ].join("\n");
  const pids = (pidFile: string) => readFileSync(pidFile, "utf8").trim().split("\n").map(Number);

  test("parent exits early: same-group, new-group, orphaned and setsid descendants are all reclaimed", async () => {
    const root = tempRoot();
    const pidFile = join(root, "pids");
    writeFileSync(pidFile, "");
    const result = await run(policy({ filesystem: { writeRoots: [{ path: root, kind: "tree" }] } }), `${escapees(pidFile)}\necho parent-exits`, { cwd: root });
    expect(result.stdout).toContain("parent-exits");
    expect(result.exitCode).toBe(0);
    const spawned = pids(pidFile);
    expect(spawned.length).toBe(hasPerl ? 4 : 3);
    expect(await allExited(spawned, 3_000)).toBe(true);
  }, 30_000);

  test("stop (abort) reclaims a running tree whose descendants changed group and session", async () => {
    const root = tempRoot();
    const pidFile = join(root, "pids");
    writeFileSync(pidFile, "");
    const controller = new AbortController();
    const running = run(policy({ filesystem: { writeRoots: [{ path: root, kind: "tree" }] } }), `${escapees(pidFile)}\necho ready\nsleep 120`, { cwd: root, signal: controller.signal });
    const deadline = Date.now() + 10_000;
    while (readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean).length < (hasPerl ? 4 : 3) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await running.catch(() => undefined);
    expect(await allExited(pids(pidFile), 3_000)).toBe(true);
  }, 30_000);

  test("Host killed with SIGKILL: the guardian notices and the sandbox tree is reclaimed", async () => {
    const root = tempRoot();
    const pidFile = join(root, "pids");
    writeFileSync(pidFile, "");
    const host = spawn(process.execPath, [join(import.meta.dir, "fixtures", "fake-host.ts"), root, `${escapees(pidFile)}\nsleep 120`], { stdio: ["ignore", "pipe", "pipe"] });
    const deadline = Date.now() + 15_000;
    while (readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean).length < (hasPerl ? 4 : 3) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    const spawned = pids(pidFile);
    expect(spawned.length).toBe(hasPerl ? 4 : 3);
    host.kill("SIGKILL");
    expect(await allExited(spawned, 5_000)).toBe(true);
  }, 30_000);

  test("exit status and signals of the command are preserved through the launcher", async () => {
    expect((await run(policy(), "exit 7")).exitCode).toBe(7);
    const killed = await run(policy(), "kill -TERM $$");
    expect(killed.signal).toBe("SIGTERM");
  }, 20_000);
});

suite("single-file grants stay bound to the approved object", () => {
  function grantFixture(options: { absent?: boolean } = {}) {
    const root = tempRoot();
    const ws = join(root, "ws");
    const outside = join(root, "outside");
    mkdirSync(ws);
    mkdirSync(outside);
    const approved = join(outside, "approved.txt");
    const other = join(outside, "other.txt");
    if (!options.absent) writeFileSync(approved, "APPROVED\n");
    writeFileSync(other, "OTHER\n");
    writeFileSync(join(ws, "x"), "WSX\n");
    linkSync(join(ws, "x"), join(ws, "x2"));
    writeFileSync(join(ws, "single"), "SINGLE\n");
    const identity: SandboxObjectIdentity = options.absent
      ? { state: "pending", parent: { path: outside, dev: lstatSync(outside).dev, ino: lstatSync(outside).ino }, remaining: ["approved.txt"] }
      : { state: "existing", dev: lstatSync(approved).dev, ino: lstatSync(approved).ino, nlink: 1, type: "file" };
    const grantPolicy = policy({ filesystem: { writeRoots: [{ path: ws, kind: "tree", origin: "workspace" }, { path: approved, kind: "file", origin: "grant", identity }] } });
    return { ws, outside, approved, other, identity, grantPolicy };
  }
  const tryAll = (lines: string[]) => lines.map((line) => `( ${line} ) 2>/dev/null`).join("; ");

  test("case 1: the sandboxed process can write or delete the approved file but never point its name at another object", async () => {
    const f = grantFixture();
    const ino = statSync(f.approved).ino;
    await run(f.grantPolicy, tryAll([
      `echo OVERWRITE > "${f.approved}"`, `echo APPEND >> "${f.approved}"`, `/usr/bin/touch "${f.approved}"`, `/bin/chmod 600 "${f.approved}"`,
    ]), { cwd: f.ws });
    expect(statSync(f.approved).ino).toBe(ino);
    expect(readFileSync(f.approved, "utf8")).toBe("OVERWRITE\nAPPEND\n");
    expect(statSync(f.approved).mode & 0o777).toBe(0o600);
    const result = await run(f.grantPolicy, tryAll([
      `ln -sf "${f.other}" "${f.approved}"`, `ln -f "${f.other}" "${f.approved}"`, `/usr/bin/chflags uchg "${f.approved}"`,
      `mkdir "${f.approved}"`, `ln "${f.ws}/x" "${f.approved}"`, `mv "${f.ws}/x" "${f.approved}"`,
      `echo PWN >> "${f.approved}"`, `rm -f "${f.approved}"`,
      `mv -f "${f.ws}/single" "${f.approved}"`, `echo MORE >> "${f.approved}"`, "echo done",
    ]), { cwd: f.ws });
    expect(result.stdout).toContain("done");
    // Whatever happened to the name, it only ever held a regular single-link file the sandbox wrote.
    expect(lstatSync(f.approved).isFile()).toBe(true);
    expect(statSync(f.approved).nlink).toBe(1);
    expect(readFileSync(f.approved, "utf8")).toBe("SINGLE\nMORE\n");
    expect(readFileSync(f.other, "utf8")).toBe("OTHER\n");
    expect(statSync(f.other).nlink).toBe(1);
    expect(statSync(join(f.ws, "x")).nlink).toBe(2);
  }, 30_000);

  test("case 3: a pending file can only come into being as a regular single-link file", async () => {
    const f = grantFixture({ absent: true });
    const attempts = [`ln -s "${f.other}" "${f.approved}"`, `mkdir "${f.approved}"`, `ln "${f.other}" "${f.approved}"`, `ln "${f.ws}/x" "${f.approved}"`,
      `mv "${f.ws}/x" "${f.approved}"`, `/usr/bin/mkfifo "${f.approved}"`];
    for (const attempt of attempts) {
      await run(f.grantPolicy, tryAll([attempt]), { cwd: f.ws });
      expect({ attempt, created: existsSync(f.approved) || (() => { try { lstatSync(f.approved); return true; } catch { return false; } })() })
        .toEqual({ attempt, created: false });
    }
    const result = await run(f.grantPolicy, tryAll([
      `echo NEW > "${f.approved}"`, `rm -f "${f.approved}"`, `echo MORE >> "${f.approved}"`, `echo PWN >> "${f.approved}"`, "echo done",
    ]), { cwd: f.ws });
    expect(result.stdout).toContain("done");
    expect(lstatSync(f.approved).isFile()).toBe(true);
    expect(statSync(f.approved).nlink).toBe(1);
    expect(readFileSync(f.approved, "utf8")).toBe("MORE\nPWN\n");
    expect(readFileSync(f.other, "utf8")).toBe("OTHER\n");
    expect(statSync(join(f.ws, "x")).nlink).toBe(2);
  }, 30_000);

  test("case 2a: an object swapped outside the sandbox after approval is refused before launch", async () => {
    const swaps: Array<[string, (f: ReturnType<typeof grantFixture>) => void, boolean?]> = [
      ["hard link to another file", (f) => { unlinkSync(f.approved); linkSync(f.other, f.approved); }],
      ["rename of another file", (f) => { renameSync(f.other, f.approved); }],
      ["symlink", (f) => { unlinkSync(f.approved); symlinkSync(f.other, f.approved); }],
      ["new alias", (f) => { linkSync(f.approved, join(f.outside, "alias")); }],
      ["pending file created by someone else", (f) => { writeFileSync(f.approved, "planted\n"); }, true],
    ];
    for (const [name, swap, absent] of swaps) {
      const f = grantFixture(absent ? { absent: true } : {});
      swap(f);
      const error = await backend.prepareLaunch({ argv: ["/usr/bin/true"], cwd: f.ws, env: {}, policy: f.grantPolicy }).catch((e: unknown) => e);
      expect({ name, refused: error instanceof SandboxLaunchRefusedError && error.kind }).toEqual({ name, refused: "not_authorizable" });
    }
  }, 30_000);

  test("case 2c: an older file renamed onto the approved name during the run is detected and ends the whole tree", async () => {
    const f = grantFixture();
    const prepared = await backend.prepareLaunch({
      argv: ["/bin/bash", "-c", `for i in $(seq 1 60); do echo W$i >> "${f.approved}" 2>/dev/null; sleep 0.1; done; echo finished`],
      cwd: f.ws, env: { PATH: "/usr/bin:/bin" }, policy: f.grantPolicy,
    });
    const replacement = new AbortController();
    const violations: SandboxGrantViolation[] = [];
    const stop = prepared.watchGrantedObjects!((violation) => { violations.push(violation); replacement.abort(); });
    const started = Date.now();
    const outcome = runProcess(prepared.executable, prepared.args, { cwd: prepared.cwd, env: prepared.env, timeoutMs: 20_000, maxOutputBytes: 65_536, signal: replacement.signal })
      .then((result) => result, (error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 500));
    // Single-link regular file, same type and link count: only dev+ino and its birthtime give it away.
    const victim = join(f.outside, "victim.txt");
    renameSync(f.other, victim);
    renameSync(victim, f.approved);
    const settled = await outcome;
    stop();
    await prepared.cleanup();
    expect(violations).toHaveLength(1);
    expect(violations[0]!.reason).toContain("created before the command started");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(JSON.stringify(settled)).not.toContain("finished");
    expect(readFileSync(f.approved, "utf8").split("\n").filter((line) => line.startsWith("W")).length).toBeLessThan(5);
  }, 30_000);

  test("case 2b: a swap outside the sandbox during the run is detected and ends the whole tree", async () => {
    const f = grantFixture();
    const prepared = await backend.prepareLaunch({
      argv: ["/bin/bash", "-c", `for i in $(seq 1 60); do echo W$i >> "${f.approved}" 2>/dev/null; sleep 0.1; done; echo finished`],
      cwd: f.ws, env: { PATH: "/usr/bin:/bin" }, policy: f.grantPolicy,
    });
    expect(prepared.watchGrantedObjects).toBeFunction();
    const replacement = new AbortController();
    const violations: SandboxGrantViolation[] = [];
    const stop = prepared.watchGrantedObjects!((violation) => { violations.push(violation); replacement.abort(); });
    const started = Date.now();
    const running = runProcess(prepared.executable, prepared.args, { cwd: prepared.cwd, env: prepared.env, timeoutMs: 20_000, maxOutputBytes: 65_536, signal: replacement.signal })
      .then((result) => result, (error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 500));
    // Swap atomically: the sandboxed loop may recreate the name between an
    // unlink and a link, so link the outside file to a side name and rename it over.
    const swap = `${f.approved}.swap`;
    linkSync(f.other, swap);
    renameSync(swap, f.approved);
    const outcome = await running;
    stop();
    await prepared.cleanup();
    expect(violations).toHaveLength(1);
    expect(violations[0]!.reason).toContain("replaced");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(JSON.stringify(outcome)).not.toContain("finished");
    // Residual race: a write may land between the swap and termination; it is bounded, not zero.
    expect(readFileSync(f.other, "utf8").split("\n").filter((line) => line.startsWith("W")).length).toBeLessThan(5);
  }, 30_000);
});

suite("launch hygiene", () => {
  test("the command sees its environment and private temp, only fds 0-2, and the launcher ignores BASH_ENV", async () => {
    const root = tempRoot();
    const temp = join(root, "tmp");
    mkdirSync(temp);
    writeFileSync(join(root, "bash-env"), `echo BASH_ENV_RAN >&2\n`);
    const result = await run(policy({ filesystem: { privateTmp: temp } }), 'echo "MARK=$MARK TMPDIR=$TMPDIR SANDBOX=$CHILI_SANDBOX OFFLINE=$CHILI_SANDBOX_NETWORK_DISABLED"; ls /dev/fd | tr "\\n" " "; echo > /dev/stderr', {
      env: { MARK: "m", BASH_ENV: join(root, "bash-env") },
    });
    expect(result.stdout).toContain(`MARK=m TMPDIR=${temp} SANDBOX=macos-seatbelt OFFLINE=1`);
    // `ls` itself opens 3 (and sometimes 4) while listing.
    expect(result.stdout).toMatch(/^0 1 2 3 (4 )?$/mu);
    // The user's bash honours BASH_ENV as usual; the launcher does not, so it runs exactly once.
    expect(result.stderr.match(/BASH_ENV_RAN/gu)?.length ?? 0).toBe(1);
    expect(result.grants).toContainEqual({ kind: "write", label: `可写私有临时目录 ${temp}` });
  }, 20_000);

  test("a write root with a symlinked component is refused", async () => {
    const root = tempRoot();
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));
    const error = await backend.prepareLaunch({ argv: ["/usr/bin/true"], cwd: "/", env: {}, policy: policy({ filesystem: { writeRoots: [{ path: join(root, "link", "ws"), kind: "tree" }] } }) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxLaunchRefusedError);
    expect((error as Error).message).toContain("symlink component");
  });

  test("launch preparation and a cached scoped probe enumerate zero directory entries", async () => {
    const ws = tempRoot();
    const extra = join(ws, "extra");
    mkdirSync(extra);
    const writeRoots = [{ path: ws, kind: "tree", origin: "workspace" }, { path: extra, kind: "tree", origin: "grant" }] as const;
    // A passing functional probe is cached per volume. A status request with writeRoots used to walk again on a hit.
    const probed = createMacOsSeatbeltBackend({ probeCache: {
      get: () => ({ backend: "macos-seatbelt", version: "cached", available: true, features: unknownSandboxFeatures("macos-seatbelt") }),
      set: () => { throw new Error("expected a cache hit"); },
    } });
    const listing = [
      spyOn(fsPromises, "readdir"), spyOn(fsPromises, "opendir"),
      spyOn(fs, "readdir"), spyOn(fs, "opendir"), spyOn(fs, "readdirSync"), spyOn(fs, "opendirSync"),
    ];
    try {
      const launch = await probed.prepareLaunch({ argv: ["/usr/bin/true"], cwd: ws, env: {}, policy: policy({ filesystem: { writeRoots } }) });
      await launch.cleanup();
      expect((await probed.probe({ workspaceRoot: ws, writeRoots })).available).toBe(true);
      for (const spy of listing) expect(spy.mock.calls).toHaveLength(0);
    } finally {
      for (const spy of listing) spy.mockRestore();
    }
  });
});

suite("probe", () => {
  test("runs real positive and negative cases with the generated profile and caches by version", async () => {
    const cache = createMemoryProbeCache();
    const probed = createMacOsSeatbeltBackend({ probeCache: cache });
    const capabilities = await probed.probe();
    expect(capabilities).toMatchObject({
      backend: "macos-seatbelt",
      available: true,
      features: {
        readAll: "supported", writeRoots: "supported", protectedObjects: "supported", hardlinkPrescan: "unsupported",
        // Required (sandbox/gate.ts) TCP connect is fully supported; listen is verified per port (decisions §8); UDP and LAN are refused.
        runtimeHardlinkBlock: "supported", offlineByDefault: "supported", loopbackConnect: "supported", loopbackListen: "supported",
        loopbackUdp: "unsupported", unixSocketPath: "supported", lan: "unsupported", internetViaProxy: "supported", processTree: "supported",
      },
    });
    expect(capabilities.version).toContain("macos-seatbelt/3");
    expect(cache.get(capabilities.version)).toEqual(capabilities);
    const started = Date.now();
    expect(await probed.probe()).toEqual(capabilities);
    expect(Date.now() - started).toBeLessThan(200);
  }, 30_000);

  test("second gate: probes on the workspace volume, caches per volume and leaves no fixture behind", async () => {
    const cache = createMemoryProbeCache();
    const probed = createMacOsSeatbeltBackend({ probeCache: cache });
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "chili-sb-volume-")));
    try {
      const capabilities = await probed.probe({ workspaceRoot: workspace });
      expect(capabilities.available).toBe(true);
      expect(capabilities.features.hardlinkPrescan).toBe("unsupported");
      expect(capabilities.features.runtimeHardlinkBlock).toBe("supported");
      const volumeKey = `${capabilities.version} volume-${statSync(workspace).dev}`;
      expect(cache.get(volumeKey)).toEqual(capabilities);
      // The probe's private directory under the workspace's .chili/ (and .chili itself, which it created) is gone.
      expect(existsSync(join(workspace, ".chili"))).toBe(false);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  test("second gate: a probe that does not finish in time leaves restricted Bash unavailable", async () => {
    const stuck: SandboxBackend = {
      id: "macos-seatbelt",
      probe: (options) => probeMacOsSeatbelt(stuck, { cache: createMemoryProbeCache(), listen: "refuse", deadlineMs: 50 }, options),
      prepareLaunch: () => new Promise(() => undefined),
    };
    const capabilities = await stuck.probe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toContain("did not finish");
    expect(capabilities.features).toEqual(unknownSandboxFeatures("macos-seatbelt"));
  }, 10_000);

  test("second gate: a negative case that fails disables restricted Bash (required feature not supported)", async () => {
    const real = createMacOsSeatbeltBackend();
    // A broken launcher that drops the protected objects: the probe's negative case must catch it.
    const broken: SandboxBackend = {
      id: "macos-seatbelt",
      probe: (options) => probeMacOsSeatbelt(broken, { cache: createMemoryProbeCache(), listen: "refuse" }, options),
      prepareLaunch: (request) => real.prepareLaunch({ ...request, policy: { ...request.policy, filesystem: { ...request.policy.filesystem, protectedObjects: [] } } }),
    };
    const capabilities = await broken.probe();
    expect(capabilities.features.protectedObjects).toBe("unsupported");
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toContain("protectedObjects=unsupported");
  }, 30_000);
});
