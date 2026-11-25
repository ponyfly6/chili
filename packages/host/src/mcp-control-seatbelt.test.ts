import { expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionId } from "@chili/protocol";
import { buildMacOsSeatbeltProfile, type SandboxBackend } from "@chili/tools";
import { createHostMcpRuntime } from "./mcp-control.js";

// Opt in on a macOS host that permits both Seatbelt and loopback / Unix listeners.
for (const connectMode of ["eager", "background", "manual"] as const) {
  test.skipIf(process.platform !== "darwin" || process.env.CHILI_MCP_SEATBELT_TEST !== "1")(
    `real stdio ${connectMode} discovery, session and reconnect respect Seatbelt and pool partitions`, async () => {
      const root = await realpath(await mkdtemp("/tmp/chili-mcp-seatbelt-"));
      const cwd = join(root, "workspace");
      const listener = createServer((socket) => socket.end());
      const oldKey = process.env.OPENAI_API_KEY;
      const sandbox: SandboxBackend = {
        id: "macos-seatbelt",
        // This adapter exercises real Seatbelt. Platform acceptance owns the production probe.
        probe: async () => ({ available: true, backend: "macos-seatbelt", version: "fixture", features: {
          readAll: "supported", writeRoots: "supported", protectedObjects: "unknown", hardlinkPrescan: "unknown",
          runtimeHardlinkBlock: "unknown", offlineByDefault: "supported", loopbackConnect: "unknown", loopbackListen: "unknown",
          unixSocketPath: "unknown", lan: "unknown", internetViaProxy: "unknown", processTree: "unknown",
        } }),
        prepareLaunch: async ({ argv, policy, cwd, env }) => {
          expect(policy.network).toEqual({ loopback: [], unixSockets: [], lan: [] });
          const definitions = ["WORKSPACE_ROOT", "TEMP_ROOT", "PROTECTED_GIT", "PROTECTED_GIT_TARGET", "PROTECTED_CHILI", "PROTECTED_CHILI_TARGET"]
            .map((name) => `-D${name}=${name.includes("GIT") ? join(cwd, ".git") : name.includes("CHILI") ? join(cwd, ".chili") : cwd}`);
          return { backend: "macos-seatbelt", executable: "/usr/bin/sandbox-exec",
            args: ["-p", buildMacOsSeatbeltProfile(cwd), ...definitions, "--", ...argv],
            env, cwd, grants: [], cleanup: async () => {} };
        },
      };
      let runtime: Awaited<ReturnType<typeof createHostMcpRuntime>> | undefined;
      try {
        await new Promise<void>((ok, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ok));
        const address = listener.address();
        if (!address || typeof address === "string") throw new Error("Missing test endpoint");
        await mkdir(cwd);
        process.env.OPENAI_API_KEY = "fake-local-test-only";
        const fixture = fileURLToPath(new URL("../../mcp/src/fixtures/stdio-permission-server.mjs", import.meta.url));
        await Bun.write(join(root, "mcp.json"), JSON.stringify({ local: { command: process.execPath,
          args: [fixture, join(root, "outside"), String(address.port)], required: true } }));
        runtime = await createHostMcpRuntime({ cwd, chiliHome: root, registries: [], connectMode,
          resolveSession: async (actor) => ({ rootSessionId: actor, revision: "1", profile: actor === "full" ? "full-access" : "auto-review" }),
          sandbox: { backend: sandbox, compilePolicy: async (_session, targets) => {
            expect(targets).toEqual({ network: [], write: [] });
            return { filesystem: { readAll: true, writeRoots: [{ kind: "tree", path: cwd }], protectedObjects: [], protectedAncestors: [], denyRead: [] },
              network: { loopback: [], lan: [], unixSockets: [] } };
          } } }, { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
        const full = { cwd, sessionId: "full" as SessionId };
        const limited = { cwd, sessionId: "limited" as SessionId };
        expect(await Bun.file(join(cwd, "observed.jsonl")).exists()).toBe(false);
        const records = async () => (await Bun.file(join(cwd, "observed.jsonl")).text()).trim().split("\n").map((line) => JSON.parse(line));
        expect((await runtime.control.connect!("local", full)).status).toBe("running");
        const hostRecords = await records();
        expect(hostRecords).toHaveLength(2);
        for (const record of hostRecords) expect(record).toMatchObject({ outsideWritable: true, connected: true, hasHostKey: false });
        await rm(join(root, "outside"));
        expect((await runtime.control.connect!("local", limited)).status).toBe("running");
        await runtime.control.disconnect!("local", limited);
        expect((await runtime.control.connect!("local", limited)).status).toBe("running");
        const all = await records();
        expect(new Set(all.map((record) => record.pid)).size).toBe(6);
        for (const record of all.slice(2)) expect(record).toMatchObject({ outsideWritable: false, connected: false, hasHostKey: false });
        expect(await Bun.file(join(root, "outside")).exists()).toBe(false);
        expect((await runtime.control.get!("local", full))?.status).toBe("running");
      } finally {
        if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = oldKey;
        await runtime?.close();
        listener.close();
        await rm(root, { recursive: true, force: true });
      }
    }, 30_000);
}
