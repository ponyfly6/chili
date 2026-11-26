import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { foreignHostOwnedPorts, hostOwnedPorts, releaseHostPortHolds } from "@chili/core";
import { prepareMcpStdioLaunch } from "@chili/mcp";
import type { SandboxBackend, SandboxLaunchRequest } from "@chili/tools";
import { createChiliHost } from "./host.js";
import { compileMcpSandboxPolicy } from "./sandbox-policy.js";
import { AVAILABLE_TEST_CAPABILITIES } from "./permission-testing.js";

/** Runs the server directly while recording what the sandbox was asked to enforce. */
function recordingBackend(launches: SandboxLaunchRequest[]): SandboxBackend {
  return {
    id: "macos-seatbelt",
    probe: async () => AVAILABLE_TEST_CAPABILITIES,
    prepareLaunch: async (launch) => {
      launches.push(launch);
      return { backend: "macos-seatbelt", executable: launch.argv[0]!, args: launch.argv.slice(1), env: launch.env, cwd: launch.cwd,
        grants: [], cleanup: async () => {} };
    },
  };
}

test("a stdio server may declare internet only with a managed egress lease", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-mcp-egress-policy-")));
  try {
    const targets = { network: [{ kind: "internet" as const }], write: [] };
    await expect(compileMcpSandboxPolicy({}, targets, root, new AbortController().signal)).rejects.toThrow("managed egress proxy");
    const policy = await compileMcpSandboxPolicy({}, targets, root, new AbortController().signal, undefined,
      { egressProxy: { port: 45_200, leaseId: "lease_mcp_1", mode: "internet" } });
    expect(policy.network.egressProxy).toMatchObject({ port: 45_200, mode: "internet" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the launch carries only the lease's proxy settings and releases the lease after the tree", async () => {
  const launches: SandboxLaunchRequest[] = [];
  const order: string[] = [];
  const server = { type: "stdio" as const, name: "web", command: "/bin/true", args: [], source: "user" as const, enabled: true, required: false,
    env: { HTTPS_PROXY: "http://corp.invalid:3128", KEEP: "1" }, permissions: { network: [{ kind: "internet" as const }], write: [] } };
  const backend = recordingBackend(launches);
  const prepared = await prepareMcpStdioLaunch(server as never, { rootSessionId: "root", profile: "auto-review", revision: "1" }, "/tmp",
    new AbortController().signal, { backend, compilePolicy: async () => ({ policy: { filesystem: { readAll: true, denyRead: [], writeRoots: [],
      protectedObjects: [], protectedAncestors: [] }, network: { loopback: [], unixSockets: [], lan: [], egressProxy: { port: 45_300, leaseId: "lease_mcp_2" } } },
      env: { HTTPS_PROXY: "http://127.0.0.1:45300", ALL_PROXY: "socks5h://127.0.0.1:45300" },
      release: async () => { order.push("release lease"); } }) });
  expect(launches[0]!.env).toMatchObject({ HTTPS_PROXY: "http://127.0.0.1:45300", ALL_PROXY: "socks5h://127.0.0.1:45300", KEEP: "1" });
  await prepared.cleanup();
  expect(order).toEqual(["release lease"]);
  // A launch that cannot be prepared never keeps the lease.
  const failing: SandboxBackend = { ...backend, prepareLaunch: async () => { throw new Error("refused"); } };
  await expect(prepareMcpStdioLaunch(server as never, { rootSessionId: "root", profile: "auto-review", revision: "1" }, "/tmp",
    new AbortController().signal, { backend: failing, compilePolicy: async () => ({ policy: launches[0]!.policy, release: async () => { order.push("released after failure"); } }) }))
    .rejects.toThrow("refused");
  expect(order).toEqual(["release lease", "released after failure"]);
});

test.skipIf(process.platform === "win32")("a Host gives an internet-declaring MCP server its own proxy lease for the server's lifetime", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-mcp-egress-")));
  const cwd = join(root, "workspace");
  const chiliHome = join(root, "home");
  const listener = createServer((socket) => socket.end());
  const launches: SandboxLaunchRequest[] = [];
  await mkdir(cwd, { recursive: true });
  await mkdir(chiliHome, { recursive: true });
  await new Promise<void>((ok, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ok));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing test endpoint");
  const fixture = fileURLToPath(new URL("../../mcp/src/fixtures/stdio-permission-server.mjs", import.meta.url));
  await Bun.write(join(chiliHome, "mcp.json"), JSON.stringify({ web: { command: process.execPath,
    args: [fixture, join(root, "outside"), String(address.port)], permissions: { network: [{ kind: "internet", purpose: "docs search" }] } } }));
  const host = await createChiliHost({ cwd, chiliHome, model: "fake", permissionProfile: "auto-review", mcpConnectMode: "manual",
    staleTurnRecoveryIntervalMs: false, sandboxBackend: recordingBackend(launches) });
  try {
    const { sessionId } = await host.service.createSession();
    const before = new Set(hostOwnedPorts({ chiliHome }));
    expect((await host.mcp.connect!("web", { cwd, sessionId }))?.status).toBe("running");
    const proxy = launches.at(-1)!.policy.network.egressProxy;
    expect(proxy).toMatchObject({ mode: "internet" });
    // The proxy port is published as Host-owned while the server runs, and the server sees only its proxy.
    expect(hostOwnedPorts({ chiliHome })).toContain(proxy!.port);
    expect(before.has(proxy!.port)).toBe(false);
    expect(launches.at(-1)!.env).toMatchObject({ HTTPS_PROXY: `http://127.0.0.1:${proxy!.port}` });
    await host.mcp.disconnect!("web", { cwd, sessionId });
    for (let attempt = 0; attempt < 100 && hostOwnedPorts({ chiliHome }).includes(proxy!.port); attempt++) await Bun.sleep(10);
    expect(hostOwnedPorts({ chiliHome })).not.toContain(proxy!.port);
  } finally {
    await host.close();
    listener.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("the trust confirmation states what declared permissions allow", async () => {
  const { mcpPermissionStatements } = await import("./mcp-control.js");
  expect(mcpPermissionStatements({ network: [{ kind: "internet" }], write: [] })).toBe("此服务可访问任意公网地址（经代理）");
  expect(mcpPermissionStatements({ network: [{ kind: "lan", address: "192.168.1.5", protocol: "tcp", port: 8080, operation: "connect" }],
    write: [{ path: "/data/out", kind: "tree" }] })).toBe("此服务可经代理连接局域网 192.168.1.5:8080/TCP；此服务可写入目录 /data/out");
  expect(mcpPermissionStatements(undefined)).toBe("无额外权限（离线，仅工作区）");
});

test.skipIf(process.platform === "win32")("an MCP server whose stop fails part-way leaves the change incomplete; the retry finishes only the failed steps (4th review §3)", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-mcp-revoke-")));
  const cwd = join(root, "workspace");
  const chiliHome = join(root, "home");
  const listener = createServer((socket) => socket.end());
  await mkdir(cwd, { recursive: true });
  await mkdir(chiliHome, { recursive: true });
  await new Promise<void>((ok, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ok));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing test endpoint");
  const fixture = fileURLToPath(new URL("../../mcp/src/fixtures/stdio-permission-server.mjs", import.meta.url));
  await Bun.write(join(chiliHome, "mcp.json"), JSON.stringify({ web: { command: process.execPath, args: [fixture, join(root, "outside"), String(address.port)] } }));
  const launches: SandboxLaunchRequest[] = [];
  let cleanups = 0;
  const backend = recordingBackend(launches);
  const failingOnce: SandboxBackend = { ...backend, prepareLaunch: async (launch) => ({ ...await backend.prepareLaunch(launch),
    cleanup: async () => { if (cleanups++ === 0) throw new Error("sandbox cleanup failed"); } }) };
  const host = await createChiliHost({ cwd, chiliHome, model: "fake", permissionProfile: "auto-review", mcpConnectMode: "manual",
    staleTurnRecoveryIntervalMs: false, sandboxBackend: failingOnce });
  try {
    const { sessionId } = await host.service.createSession();
    expect((await host.mcp.connect!("web", { cwd, sessionId }))?.status).toBe("running");
    const current = await host.permissions.getSession(sessionId);
    const condition = { expectedRevision: current.revision, idempotencyKey: "mcp-revoke" };
    const failed = await host.permissions.setSession(sessionId, "request-approval", condition).catch((error: unknown) => error);
    expect((failed as Error).name).toBe("PermissionTighteningIncompleteError");
    expect((failed as Error).message).toContain("sandbox cleanup failed");
    expect((await host.permissions.getSession(sessionId)).tighteningIncomplete).toContain("sandbox cleanup failed");
    expect(cleanups).toBe(1);
    // The retried request runs the failed step again (not the whole close) and then reports success.
    const retried = await host.permissions.setSession(sessionId, "request-approval", condition);
    expect(retried.profile).toBe("request-approval");
    expect(retried.tighteningIncomplete).toBeUndefined();
    expect(cleanups).toBe(2);
  } finally {
    await host.close();
    listener.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("the trust confirmation never accepts a server declaring Chili's reserved ports or writes into its state or agent metadata (4th review §2, §4)", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-mcp-limits-")));
  const cwd = join(root, "workspace");
  const chiliHome = join(root, "home");
  await mkdir(cwd, { recursive: true });
  await mkdir(chiliHome, { recursive: true });
  const server = (permissions: unknown) => ({ command: "/bin/true", permissions });
  await Bun.write(join(chiliHome, "mcp.json"), JSON.stringify({
    proxyPool: server({ network: [{ kind: "loopback", protocol: "tcp", port: 47_650, operation: "connect" }] }),
    controlPool: server({ network: [{ kind: "loopback", protocol: "tcp", port: 47_500, operation: "connect" }] }),
    store: server({ write: [{ path: join(chiliHome, "chili.sqlite"), kind: "file" }] }),
    metadata: server({ write: [{ path: join(cwd, ".agents"), kind: "tree" }] }),
    nested: server({ write: [{ path: join(cwd, "packages", "app", ".codex", "config.toml"), kind: "file" }] }),
    fine: server({ network: [{ kind: "loopback", protocol: "tcp", port: 5432, operation: "connect" }], write: [{ path: join(chiliHome, "memory"), kind: "tree" }] }),
    // Outside the workspace these names are ordinary paths an approval may open.
    userCodex: server({ write: [{ path: join(root, "user-home", ".codex"), kind: "tree" }] }),
  }));
  const host = await createChiliHost({ cwd, chiliHome, model: "fake", permissionProfile: "auto-review", mcpConnectMode: "manual",
    staleTurnRecoveryIntervalMs: false, sandboxBackend: recordingBackend([]) });
  try {
    const { servers } = await host.mcp.list({ cwd });
    const enabled = Object.fromEntries(servers.map((entry) => [entry.name, entry.enabled]));
    // A nested same-named directory is ordinary workspace content (round 5 §5).
    expect(enabled).toEqual({ proxyPool: false, controlPool: false, store: false, metadata: false, nested: true, fine: true, userCodex: true });
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("an MCP server whose tree has not confirmed its end keeps its proxy port reserved with forwarding cut, until the retry confirms it (round 5 §3, §4)", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-mcp-lease-hold-")));
  const cwd = join(root, "workspace");
  const chiliHome = join(root, "home");
  const listener = createServer((socket) => socket.end());
  const launches: SandboxLaunchRequest[] = [];
  await mkdir(cwd, { recursive: true });
  await mkdir(chiliHome, { recursive: true });
  await new Promise<void>((ok, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ok));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing test endpoint");
  const fixture = fileURLToPath(new URL("../../mcp/src/fixtures/stdio-permission-server.mjs", import.meta.url));
  await Bun.write(join(chiliHome, "mcp.json"), JSON.stringify({ web: { command: process.execPath,
    args: [fixture, join(root, "outside"), String(address.port)], cwd, permissions: { network: [{ kind: "internet", purpose: "docs search" }] } } }));
  const host = await createChiliHost({ cwd, chiliHome, model: "fake", permissionProfile: "auto-review", mcpConnectMode: "manual",
    staleTurnRecoveryIntervalMs: false, sandboxBackend: recordingBackend(launches) });
  let guardian: number | undefined;
  try {
    const { sessionId } = await host.service.createSession();
    expect((await host.mcp.connect!("web", { cwd, sessionId }))?.status).toBe("running");
    const port = launches.at(-1)!.policy.network.egressProxy!.port;
    // The server's guardian is its parent: freeze it so the stop cannot be confirmed.
    const observed = JSON.parse((await Bun.file(join(cwd, "observed.jsonl")).text()).trim().split("\n").at(-1)!) as { pid: number };
    guardian = Number(Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(observed.pid)]).stdout.toString().trim());
    process.kill(guardian, "SIGSTOP");
    const current = await host.permissions.getSession(sessionId);
    const condition = { expectedRevision: current.revision, idempotencyKey: "mcp-lease-hold" };
    const failed = await host.permissions.setSession(sessionId, "request-approval", condition).catch((error: unknown) => error);
    expect((failed as Error).name).toBe("PermissionTighteningIncompleteError");
    // The port stays Chili's (no other lease can get it) but forwards nothing any more.
    expect(hostOwnedPorts({ chiliHome })).toContain(port);
    const refused = await new Promise<boolean>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("data", () => resolve(false));
      socket.once("close", () => resolve(true));
      socket.once("error", () => resolve(true));
      socket.once("connect", () => socket.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"));
    });
    expect(refused).toBe(true);
    // The retry runs the stop again (killing the frozen group), then releases the port.
    const retried = await host.permissions.setSession(sessionId, "request-approval", condition);
    expect(retried.tighteningIncomplete).toBeUndefined();
    for (let attempt = 0; attempt < 100 && hostOwnedPorts({ chiliHome }).includes(port); attempt++) await Bun.sleep(20);
    expect(hostOwnedPorts({ chiliHome })).not.toContain(port);
  } finally {
    if (guardian) { try { process.kill(guardian, "SIGKILL"); } catch { /* Already gone. */ } }
    await host.close();
    listener.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

test.skipIf(process.platform === "win32")("Host shutdown ends process trees before proxy ports; a tree that did not end keeps its port held across processes (round 6 §3)", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-host-close-order-")));
  const cwd = join(root, "workspace");
  const chiliHome = join(root, "home");
  const listener = createServer((socket) => socket.end());
  const launches: SandboxLaunchRequest[] = [];
  await mkdir(cwd, { recursive: true });
  await mkdir(chiliHome, { recursive: true });
  await new Promise<void>((ok, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ok));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing test endpoint");
  const fixture = fileURLToPath(new URL("../../mcp/src/fixtures/stdio-permission-server.mjs", import.meta.url));
  await Bun.write(join(chiliHome, "mcp.json"), JSON.stringify({ web: { command: process.execPath,
    args: [fixture, join(root, "outside"), String(address.port)], cwd, permissions: { network: [{ kind: "internet", purpose: "docs search" }] } } }));
  const host = await createChiliHost({ cwd, chiliHome, model: "fake", permissionProfile: "auto-review", mcpConnectMode: "manual",
    staleTurnRecoveryIntervalMs: false, sandboxBackend: recordingBackend(launches), permissionReclaimTimeoutMs: 200 });
  let guardian: number | undefined;
  try {
    const { sessionId } = await host.service.createSession();
    expect((await host.mcp.connect!("web", { cwd, sessionId }))?.status).toBe("running");
    const port = launches.at(-1)!.policy.network.egressProxy!.port;
    const observed = JSON.parse((await Bun.file(join(cwd, "observed.jsonl")).text()).trim().split("\n").at(-1)!) as { pid: number };
    guardian = Number(Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(observed.pid)]).stdout.toString().trim());
    // The server's guardian is frozen: shutdown cannot confirm the tree's end.
    process.kill(guardian, "SIGSTOP");
    await host.close().catch(() => undefined);
    // The port is still Chili's for every other process, held for the frozen group.
    expect(foreignHostOwnedPorts({ chiliHome })).toContain(port);
    releaseHostPortHolds({ chiliHome });
    expect(foreignHostOwnedPorts({ chiliHome })).toContain(port);
    // Once the group has ended, the hold goes away.
    process.kill(-guardian, "SIGKILL");
    for (let attempt = 0; attempt < 100 && foreignHostOwnedPorts({ chiliHome }).includes(port); attempt++) await Bun.sleep(20);
    expect(foreignHostOwnedPorts({ chiliHome })).not.toContain(port);
  } finally {
    if (guardian) { try { process.kill(-guardian, "SIGKILL"); } catch { /* Already gone. */ } }
    await host.close().catch(() => undefined);
    listener.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

test.skipIf(process.platform === "win32")("Git pointer files an MCP stdio server created are quarantined once its tree ends, like after Bash (round 6 §4)", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-mcp-quarantine-")));
  const cwd = join(root, "workspace");
  const chiliHome = join(root, "home");
  const listener = createServer((socket) => socket.end());
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(chiliHome, { recursive: true });
  await new Promise<void>((ok, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ok));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing test endpoint");
  // The fixture writes its first argument: here a Git pointer file the backend could not pre-block.
  const pointer = join(cwd, ".git", "commondir");
  const fixture = fileURLToPath(new URL("../../mcp/src/fixtures/stdio-permission-server.mjs", import.meta.url));
  await Bun.write(join(chiliHome, "mcp.json"), JSON.stringify({ web: { command: process.execPath, args: [fixture, pointer, String(address.port)], cwd } }));
  const launches: SandboxLaunchRequest[] = [];
  const backend = recordingBackend(launches);
  const watching: SandboxBackend = { ...backend, prepareLaunch: async (launch) => ({ ...await backend.prepareLaunch(launch), watchAbsentAfterExit: [pointer] }) };
  const host = await createChiliHost({ cwd, chiliHome, model: "fake", permissionProfile: "auto-review", mcpConnectMode: "manual",
    staleTurnRecoveryIntervalMs: false, sandboxBackend: watching });
  try {
    const { sessionId } = await host.service.createSession();
    expect((await host.mcp.connect!("web", { cwd, sessionId }))?.status).toBe("running");
    expect(await Bun.file(pointer).exists()).toBe(true);
    await host.mcp.disconnect!("web", { cwd, sessionId });
    expect(await Bun.file(pointer).exists()).toBe(false);
    const batches = await readdir(join(chiliHome, "run", "quarantine"));
    expect(batches).toHaveLength(1);
    expect(await readdir(join(chiliHome, "run", "quarantine", batches[0]!))).toContain("1-commondir");
  } finally {
    await host.close();
    listener.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
