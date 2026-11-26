import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeEvent, SessionId } from "@chili/protocol";
import type { SandboxBackend } from "@chili/tools";
import { createHostMcpRuntime } from "./mcp-control.js";

/** D5 on Linux: Git pointer files an MCP stdio tree created are quarantined once that tree has ended. */
test.skipIf(process.platform === "win32")("a Git pointer file created by a sandboxed MCP stdio server is quarantined when it stops", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-mcp-quarantine-")));
  const cwd = join(root, "workspace");
  const pointer = join(cwd, ".git", "commondir");
  const listener = createServer((socket) => socket.end());
  const events: RuntimeEvent[] = [];
  let cleaned = 0;
  const sandbox: SandboxBackend = {
    id: "linux-bwrap",
    probe: async () => ({ available: true, backend: "linux-bwrap", version: "fixture", features: {
      readAll: "supported", writeRoots: "supported", protectedObjects: "supported", hardlinkPrescan: "unknown",
      runtimeHardlinkBlock: "unknown", offlineByDefault: "supported", loopbackConnect: "unknown", loopbackListen: "unknown",
      unixSocketPath: "unknown", lan: "unknown", internetViaProxy: "unknown", processTree: "unknown",
    } }),
    // Runs the fixture directly; only the after-exit watch list matters here.
    prepareLaunch: async ({ argv, cwd: launchCwd, env }) => ({ backend: "linux-bwrap", executable: argv[0]!, args: argv.slice(1), env, cwd: launchCwd,
      grants: [], cleanup: async () => { cleaned += 1; }, watchAbsentAfterExit: [pointer] }),
  };
  let runtime: Awaited<ReturnType<typeof createHostMcpRuntime>> | undefined;
  try {
    await new Promise<void>((ok, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ok));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Missing test endpoint");
    await mkdir(join(cwd, ".git"), { recursive: true });
    const fixture = fileURLToPath(new URL("../../mcp/src/fixtures/stdio-permission-server.mjs", import.meta.url));
    await Bun.write(join(root, "mcp.json"), JSON.stringify({ local: { command: process.execPath,
      args: [fixture, join(root, "outside"), String(address.port)], required: true } }));
    runtime = await createHostMcpRuntime({ cwd, chiliHome: root, registries: [], connectMode: "manual",
      events: { publish: async (event) => { events.push(event); } },
      resolveSession: async (actor) => ({ rootSessionId: actor, revision: "1", profile: "auto-review" }),
      sandbox: { backend: sandbox, compilePolicy: async () => ({
        filesystem: { readAll: true, writeRoots: [{ kind: "tree", path: cwd }], protectedObjects: [], protectedAncestors: [], denyRead: [] },
        network: { loopback: [], lan: [], unixSockets: [] } }) } },
      { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
    const scope = { cwd, sessionId: "limited" as SessionId };
    expect((await runtime.control.connect!("local", scope)).status).toBe("running");
    // What the server's tree would do inside the sandbox: plant a pointer file Git reads.
    await writeFile(pointer, "../../elsewhere/.git\n");
    await runtime.control.disconnect!("local", scope);

    expect(cleaned).toBeGreaterThan(0);
    expect(existsSync(pointer)).toBe(false);
    const quarantine = join(root, "run", "quarantine");
    const [batch] = readdirSync(quarantine);
    expect(readdirSync(join(quarantine, batch!)).sort()).toEqual(["1-commondir", "manifest.json"]);
    expect(readFileSync(join(quarantine, batch!, "1-commondir"), "utf8")).toBe("../../elsewhere/.git\n");
    const warning = events.find((event) => event.type === "mcp.diagnostic" && event.payload.code === "mcp_git_pointer_quarantined");
    expect(warning?.payload).toMatchObject({ serverName: "local", level: "warning" });
    expect(String((warning?.payload as { message?: string } | undefined)?.message)).toContain(pointer);
  } finally {
    await runtime?.close();
    listener.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
