import { expect, test } from "bun:test";
import type { SandboxBackend, SandboxCapabilities, SandboxLaunchRequest, SandboxPolicy } from "@chili/tools";
import type { McpServerConfig } from "./config.js";
import { mcpNetworkPermissionHint, prepareMcpStdioLaunch } from "./stdio-launch.js";

const session = { rootSessionId: "root", revision: "rev1", profile: "auto-review" } as const;
const server: Extract<McpServerConfig, { type: "stdio" }> = { name: "local", command: "/usr/bin/env", args: [],
  env: { MCP_TEST: "set" }, type: "stdio", source: "user", enabled: true, required: false, trust: false, raw: {} };
const policy: SandboxPolicy = { filesystem: { readAll: true, denyRead: [], protectedObjects: [], protectedAncestors: [],
  writeRoots: [{ path: "/workspace", kind: "tree" }] }, network: { loopback: [], lan: [], unixSockets: [] } };
const features: SandboxCapabilities["features"] = { readAll: "supported", writeRoots: "supported", protectedObjects: "supported",
  hardlinkPrescan: "supported", runtimeHardlinkBlock: "supported", offlineByDefault: "supported", loopbackConnect: "supported",
  loopbackListen: "supported", unixSocketPath: "supported", lan: "supported", internetViaProxy: "supported", processTree: "supported" };

test.skipIf(process.platform === "win32")("restricted launch probes the backend, passes exactly the declared targets and filters the actual child env", async () => {
  const prepared: SandboxLaunchRequest[] = [];
  let available = true;
  const backend: SandboxBackend = {
    id: "macos-seatbelt",
    probe: async () => ({ backend: "macos-seatbelt", version: "fixture", available, disabledReason: "feature probe failed", features }),
    prepareLaunch: async (request) => {
      prepared.push(request);
      return { backend: "macos-seatbelt", executable: request.argv[0]!, args: request.argv.slice(1),
        cwd: request.cwd, env: request.env, grants: [], cleanup: async () => {} };
    },
  };
  const signal = new AbortController().signal;
  const declared = { network: [{ kind: "loopback", port: 1234, protocol: "tcp", operation: "connect" }],
    write: [{ kind: "file", path: "/tmp/one" }] } as const;
  const sandbox = { backend, compilePolicy: async (authority: typeof session | { profile: string }, targets: typeof server.permissions) => {
    expect(authority).toEqual(session);
    expect(targets).toEqual(declared);
    return { filesystem: { ...policy.filesystem, writeRoots: [...policy.filesystem.writeRoots, ...declared.write] },
      network: { ...policy.network, loopback: [{ port: 1234, protocol: "tcp", operation: "connect" } as const] } };
  } };
  const oldKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fake-local-test-only";
  try {
    const spec = await prepareMcpStdioLaunch({ ...server, permissions: declared }, session, process.cwd(), signal, sandbox);
    expect(prepared[0]?.policy).toEqual({ filesystem: { ...policy.filesystem, writeRoots: [...policy.filesystem.writeRoots, ...declared.write] },
      network: { loopback: [{ protocol: "tcp", operation: "connect", port: 1234 }], lan: [], unixSockets: [] } });
    // The child reports the comparison through its exit code.
    const child = Bun.spawn(["/bin/sh", "-c", 'test -z "${OPENAI_API_KEY+x}" && test "$MCP_TEST" = set'], { env: spec.env });
    expect(await child.exited).toBe(0);
    available = false;
    await expect(prepareMcpStdioLaunch(server, session, "/workspace", signal, sandbox)).rejects.toThrow("feature probe failed");
    await expect(prepareMcpStdioLaunch(server, { ...session, profile: "full-access", restrictedDelegation: true }, "/workspace", signal, sandbox)).rejects.toThrow("feature probe failed");
    expect(prepared).toHaveLength(1);
  } finally {
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldKey;
  }
});

test("legacy offline services receive a structured hint only for a plausible network failure", () => {
  expect(mcpNetworkPermissionHint(server, "connect EPERM", session)?.code).toBe("mcp_network_permission_missing");
  expect(mcpNetworkPermissionHint(server, "invalid config", session)).toBeUndefined();
  expect(mcpNetworkPermissionHint(server, "connect EPERM", { ...session, profile: "full-access" })).toBeUndefined();
});
