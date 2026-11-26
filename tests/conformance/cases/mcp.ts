/**
 * M1 (design §7): MCP approval modes with service- and tool-level overrides,
 * server-declared read-only hints, the three human memory scopes, "always
 * allow" writing only the target tool in the user config, a replaced server
 * under the same name, and stdio servers holding only their declared
 * permissions. Real stdio servers, real Host, fake human over SDK/HTTP.
 */
import { strict as assert } from "node:assert";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resultText, type ConformanceSession, type Harness, type ScriptedCall } from "../harness.js";
import { startTcpRecorder } from "../fixtures.js";
import { MCP_FIXTURE } from "./process.js";
import type { CaseContext, ConformanceCase } from "../runner.js";

function mcpCall(server: string, tool: string): ScriptedCall[] {
  const name = `mcp__${server}__${tool}`;
  return [{ tool: "tool_search", input: { query: `select:${name}` } }, { tool: name, input: {} }];
}

async function connectAll(h: Harness, s: ConformanceSession, servers: readonly string[]): Promise<void> {
  for (const server of servers) await h.host.mcp.connect!(server, { sessionId: s.id, cwd: h.workspace });
}

/** Cards shown (by tool name) while `run` executes. */
async function cardsDuring(h: Harness, run: () => Promise<unknown>): Promise<string[]> {
  const before = h.human.seen.length;
  await run();
  return h.human.cards.slice(before).map((card) => card.toolName);
}

const M1: ConformanceCase = {
  id: "M1",
  title: "MCP approval modes, overrides, read-only hints, memory scopes, always-allow scope, replaced server, declared stdio permissions",
  async run(ctx: CaseContext) {
    const declaredPort = await startTcpRecorder("m1-declared");
    const otherPort = await startTcpRecorder("m1-other");
    const scratch = await ctx.scratch("host");
    const outside = join(scratch, "outside");
    const chiliHome = join(scratch, "chili-home");
    await mkdir(outside, { recursive: true });
    await mkdir(chiliHome, { recursive: true });
    const server = (port: number, extra: Record<string, unknown> = {}) => ({ command: process.execPath, args: [MCP_FIXTURE, outside, String(port)], required: true, ...extra });
    const config = {
      servers: {
        auto: server(otherPort.port),
        approved: server(otherPort.port, { default_tools_approval_mode: "approve", tools: { mutate: { approval_mode: "prompt" } } }),
        prompted: server(otherPort.port, { default_tools_approval_mode: "prompt" }),
        declared: server(declaredPort.port, { permissions: { network: [{ kind: "loopback", protocol: "tcp", port: declaredPort.port, operation: "connect" }] } }),
        undeclared: server(declaredPort.port),
      },
    };
    const configPath = join(chiliHome, "mcp.json");
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const h = await ctx.harness({ scratch, chiliHome });
    try {
      await ctx.check("approval modes: auto trusts the server's readOnlyHint only, approve skips, prompt always asks; tool overrides beat the service default", async (note) => {
        const s = await h.session("request-approval");
        await connectAll(h, s, ["auto", "approved", "prompted"]);
        h.human.defaultAction = "allow_once";
        const seen: Record<string, string[]> = {};
        for (const [serverName, tool] of [["auto", "lookup"], ["auto", "mutate"], ["approved", "lookup"], ["approved", "mutate"], ["prompted", "lookup"]] as const) {
          seen[`${serverName}.${tool}`] = await cardsDuring(h, () => s.run(mcpCall(serverName, tool)));
        }
        h.human.defaultAction = undefined;
        const asked = Object.fromEntries(Object.entries(seen).map(([key, cards]) => [key, cards.length]));
        assert.deepEqual(asked, { "auto.lookup": 0, "auto.mutate": 1, "approved.lookup": 0, "approved.mutate": 1, "prompted.lookup": 1 }, JSON.stringify(asked));
        const card = h.human.cards.at(-1)!;
        assert(card.options.includes("allow_always"), `MCP cards offer allow_always: ${card.options.join(",")}`);
        note(`cards per call: ${JSON.stringify(asked)}`);
      });

      await ctx.check("memory scopes: once asks again, session remembers this root only, always persists only this tool in the user config", async (note) => {
        const s1 = await h.session("request-approval");
        await connectAll(h, s1, ["auto"]);
        h.human.push("allow_once", "allow_session");
        const once = await cardsDuring(h, () => s1.run([...mcpCall("auto", "mutate"), ...mcpCall("auto", "mutate").slice(1)]));
        assert.equal(once.length, 2, "allow_once: the next call asks again");
        const remembered = await cardsDuring(h, () => s1.run(mcpCall("auto", "mutate")));
        assert.equal(remembered.length, 0, "allow_session: no card in the same root conversation");
        const s2 = await h.session("request-approval");
        await connectAll(h, s2, ["auto"]);
        const before = await readFile(configPath, "utf8");
        h.human.push("allow_always");
        const otherRoot = await cardsDuring(h, () => s2.run(mcpCall("auto", "mutate")));
        assert.equal(otherRoot.length, 1, "another root conversation asks again");
        type Stored = { servers: Record<string, { tools?: Record<string, { approval_mode?: string; approval_identity?: string }> }> };
        const after = JSON.parse(await readFile(configPath, "utf8")) as Stored;
        const original = JSON.parse(before) as Stored;
        assert.equal(after.servers.auto?.tools?.mutate?.approval_mode, "approve");
        assert(after.servers.auto?.tools?.mutate?.approval_identity, "the grant is bound to the server identity");
        for (const name of Object.keys(original.servers)) {
          if (name === "auto") continue;
          assert.deepEqual(after.servers[name], original.servers[name], `${name} was modified by allow_always`);
        }
        assert.deepEqual(Object.keys(after.servers.auto?.tools ?? {}), ["mutate"], "only the target tool was written");
        const s3 = await h.session("request-approval");
        await connectAll(h, s3, ["auto"]);
        assert.equal((await cardsDuring(h, () => s3.run(mcpCall("auto", "mutate")))).length, 0, "allow_always applies to new conversations");
        assert.equal((await cardsDuring(h, () => { h.human.push("deny"); return s3.run(mcpCall("auto", "probe")); })).length, 1, "other tools of the server still ask");
        note("once: 2 cards; session: 0 in-root, 1 in another root; always: user mcp.json gained only servers.auto.tools.mutate");
      });

      await ctx.check("the same name for a different server does not inherit an always-allow grant", async (note) => {
        const current = JSON.parse(await readFile(configPath, "utf8")) as { servers: Record<string, { args: string[] }> };
        current.servers.auto!.args = [...current.servers.auto!.args, "--replaced"];
        await writeFile(configPath, `${JSON.stringify(current, null, 2)}\n`);
        await h.host.mcp.reload?.({ cwd: h.workspace });
        const s = await h.session("request-approval");
        await connectAll(h, s, ["auto"]);
        h.human.push("deny");
        const cards = await cardsDuring(h, () => s.run(mcpCall("auto", "mutate")));
        assert.equal(cards.length, 1, "the replaced server's tool asks again");
        note("args changed under the name 'auto' → the stored grant no longer matched; a card was shown");
      });

      await ctx.check("a stdio server only holds the permissions it declares", async (note) => {
        const s = await h.session("auto-review");
        const before = declaredPort.connections();
        await connectAll(h, s, ["declared", "undeclared"]);
        const records = (await readFile(join(h.workspace, "observed.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { pid: number; outsideWritable: boolean; connected: boolean });
        const { calls } = await s.run([...mcpCall("declared", "probe"), ...mcpCall("undeclared", "probe")]);
        const results = calls.filter((call) => call.toolName.endsWith("__probe")).map((call) => JSON.parse(resultText(call).match(/\{[^}]*"pid"[^}]*\}/)?.[0] ?? "{}") as { connected?: boolean; outsideWritable?: boolean });
        assert.deepEqual(results.map((result) => [result.connected, result.outsideWritable]), [[true, false], [false, false]], resultText(calls.at(-1)));
        assert(declaredPort.connections() - before >= 2, `declared port connections: ${declaredPort.connections() - before}`);
        note(`declared server reached its port at start and call time, undeclared did not; neither wrote outside (${records.length} starts recorded)`);
      });
    } finally {
      await declaredPort.close();
      await otherPort.close();
    }
  },
};

export const MCP_CASES: readonly ConformanceCase[] = [M1];
