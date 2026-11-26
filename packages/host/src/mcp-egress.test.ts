import { expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostOwnedPorts } from "@chili/core";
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
