import { expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionId } from "@chili/protocol";
import type { SandboxBackend, SandboxGrantViolation } from "@chili/tools";
import { createHostMcpRuntime } from "./mcp-control.js";

/** Design §2.1: a path-authorized object replaced outside the sandbox ends the MCP server's whole tree. */
test.skipIf(process.platform === "win32")("a replaced granted object stops a sandboxed MCP stdio server", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-mcp-watch-")));
  const cwd = join(root, "workspace");
  const listener = createServer((socket) => socket.end());
  let violate: ((violation: SandboxGrantViolation) => void) | undefined;
  let stopped = 0;
  const sandbox: SandboxBackend = {
    id: "macos-seatbelt",
    probe: async () => ({ available: true, backend: "macos-seatbelt", version: "fixture", features: {
      readAll: "supported", writeRoots: "supported", protectedObjects: "supported", hardlinkPrescan: "unknown",
      runtimeHardlinkBlock: "unknown", offlineByDefault: "supported", loopbackConnect: "unknown", loopbackListen: "unknown",
      unixSocketPath: "unknown", lan: "unknown", internetViaProxy: "unknown", processTree: "unknown",
    } }),
    // Runs the fixture directly; only the watch contract matters here.
    prepareLaunch: async ({ argv, cwd: launchCwd, env }) => ({ backend: "macos-seatbelt", executable: argv[0]!, args: argv.slice(1), env, cwd: launchCwd,
      grants: [], cleanup: async () => {}, watchGrantedObjects: (onViolation) => { violate = onViolation; return () => { stopped += 1; }; } }),
  };
  let runtime: Awaited<ReturnType<typeof createHostMcpRuntime>> | undefined;
  try {
    await new Promise<void>((ok, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ok));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Missing test endpoint");
    await mkdir(cwd);
    const fixture = fileURLToPath(new URL("../../mcp/src/fixtures/stdio-permission-server.mjs", import.meta.url));
    await Bun.write(join(root, "mcp.json"), JSON.stringify({ local: { command: process.execPath,
      args: [fixture, join(root, "outside"), String(address.port)], required: true } }));
    runtime = await createHostMcpRuntime({ cwd, chiliHome: root, registries: [], connectMode: "manual",
      resolveSession: async (actor) => ({ rootSessionId: actor, revision: "1", profile: "auto-review" }),
      sandbox: { backend: sandbox, compilePolicy: async () => ({
        filesystem: { readAll: true, writeRoots: [{ kind: "tree", path: cwd }], protectedObjects: [], protectedAncestors: [], denyRead: [] },
        network: { loopback: [], lan: [], unixSockets: [] } }) } },
      { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
    const scope = { cwd, sessionId: "limited" as SessionId };
    expect((await runtime.control.connect!("local", scope)).status).toBe("running");
    expect(violate).toBeFunction();
    violate!({ path: join(cwd, "granted.txt"), reason: "inode changed" });
    for (let attempt = 0; attempt < 200 && (await runtime.control.get!("local", scope))?.status === "running"; attempt++) await Bun.sleep(10);
    expect((await runtime.control.get!("local", scope))?.status).not.toBe("running");
    expect(stopped).toBeGreaterThan(0);
  } finally {
    await runtime?.close();
    listener.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
