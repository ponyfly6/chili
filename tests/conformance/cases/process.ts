/**
 * P1–P2 (design §5.2, §3.2, §7.2, §11): grants follow the whole process tree
 * and die with it (stop, archive, Host crash); rg, the Git helper and MCP
 * stdio servers run as real sandboxed children; a capability-less runner
 * cannot bypass the probe.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BashRunner, SandboxBackend, SandboxCapabilities } from "@chili/tools";
import type { ChiliEvent, RuntimePermissionProfileId } from "@chili/protocol";
import { bash, bashData, escalated, git, Harness, initRepo, loopbackConnect, resultText, waitUntil, type ConformanceSession } from "../harness.js";
import { processesWithMarker, startAdjacentPair, startTcpRecorder, uniqueMarker } from "../fixtures.js";
import type { CaseContext, ConformanceCase } from "../runner.js";

const CURL = "curl -sS --max-time 3";
const HERE = dirname(fileURLToPath(import.meta.url));
export const MCP_FIXTURE = join(HERE, "..", "fixtures", "mcp-probe-server.mjs");

async function leaseRecords(chiliHome: string): Promise<string[]> {
  try { return await readdir(join(chiliHome, "run", "leases")); } catch { return []; }
}

function processIdOf(call: { result?: { structuredData?: unknown } } | undefined): string {
  const id = (call?.result?.structuredData as { processId?: string } | undefined)?.processId;
  if (!id) throw new Error(`no processId in ${JSON.stringify(call?.result).slice(0, 400)}`);
  return id;
}

function settled(events: readonly ChiliEvent[], processId: string): { status?: string } | undefined {
  const event = events.find((item) => item.type === "process.settled" && (item.payload as { processId?: string }).processId === processId);
  return event?.payload as { status?: string } | undefined;
}

function leaseLabels(events: readonly ChiliEvent[], processId: string): string[] {
  return events.flatMap((event) => event.type === "process.snapshot" ? (event.payload as { processes: Array<{ processId: string; leaseSummary?: { label: string } }> }).processes : [])
    .filter((item) => item.processId === processId && item.leaseSummary).map((item) => item.leaseSummary!.label);
}

/** Descendants that stay in the group, leave the process group, and leave the session. */
function descendants(marker: string): string {
  return [
    `(exec -a ${marker}-child /bin/sleep 60) &`,
    `set -m; (exec -a ${marker}-pgrp /bin/sleep 60) & set +m`,
    `if command -v setsid >/dev/null 2>&1; then setsid -f /bin/bash -c 'exec -a ${marker}-setsid /bin/sleep 60'; `
      + `elif [ -x /usr/bin/perl ]; then /usr/bin/perl -MPOSIX -e 'POSIX::setsid(); exec { "/bin/sleep" } "${marker}-setsid", "60"' & fi`,
  ].join("\n");
}

async function startHeldTree(h: Harness, s: ConformanceSession, held: { port: number }, marker: string): Promise<string> {
  h.human.push("allow_once");
  const call = escalated([
    `exec 3<>/dev/tcp/127.0.0.1/${held.port}`,
    `printf 'GET /held HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n' >&3`,
    descendants(marker),
    "wait",
  ].join("\n"), { network: [loopbackConnect(held.port)] });
  const { calls } = await s.run([{ ...call, input: { ...call.input, background: true } }]);
  return processIdOf(calls[0]);
}

const P1: ConformanceCase = {
  id: "P1",
  title: "Grants follow foreground, background and grandchild processes; stop, archive and a Host crash leave no process, stream, lease or grant",
  async run(ctx: CaseContext) {
    const h = await ctx.harness();
    const [granted, neighbour] = await startAdjacentPair("p1");
    try {
      await ctx.check("foreground, background, grandchild and new-process-group descendants use the same grant; the list shows it", async (note) => {
        const s = await h.session("request-approval");
        h.human.push("allow_once");
        const fg = await s.run([escalated([
          `${CURL} http://127.0.0.1:${granted.port}/fg`,
          `/bin/bash -c "/bin/bash -c '${CURL} http://127.0.0.1:${granted.port}/grandchild'"`,
          `set -m; ( ${CURL} http://127.0.0.1:${granted.port}/fg-pgrp ) & set +m; wait`,
          `${CURL} http://127.0.0.1:${neighbour.port}/neighbour || echo blocked-neighbour`,
        ].join("\n"), { network: [loopbackConnect(granted.port)] })]);
        assert.match(bashData(fg.calls[0]).stdout ?? "", /blocked-neighbour/, resultText(fg.calls[0]));
        h.human.push("allow_once");
        const bg = await s.run([{ tool: "bash", input: {
          command: [`${CURL} http://127.0.0.1:${granted.port}/bg-parent`,
            `( sleep 0.3; ${CURL} http://127.0.0.1:${granted.port}/bg-child ) &`,
            `set -m; ( sleep 0.6; ${CURL} http://127.0.0.1:${granted.port}/bg-pgrp ) & set +m`, "wait"].join("\n"),
          background: true, sandbox_permissions: "require_escalated", justification: "Background fixture client", permission_targets: { network: [loopbackConnect(granted.port)], write: [] },
        } }]);
        const processId = processIdOf(bg.calls[0]);
        const paths = ["/fg", "/grandchild", "/fg-pgrp", "/bg-parent", "/bg-child", "/bg-pgrp"];
        const reached = await waitUntil(() => paths.every((path) => granted.requests().some((line) => line.includes(` ${path} `))), 8_000);
        assert(reached, `granted port saw: ${granted.requests().join(", ")}`);
        assert.equal(neighbour.connections(), 0);
        await waitUntil(() => settled(h.events, processId) !== undefined, 8_000);
        const labels = leaseLabels(h.events, processId);
        assert(labels.some((label) => label.includes(`localhost:${granted.port}`)), `process list shows the grant: ${labels.join(" / ")}`);
        assert(settled(h.events, processId) !== undefined, "the background tree settled");
        assert(await waitUntil(async () => (await leaseRecords(h.chiliHome)).length === 0, 3_000), "no lease record after the tree ended");
        note(`requests: ${granted.requests().map((line) => line.split(" ")[1]).join(",")}; list label: ${labels[0]}; leases after: 0`);
      });

      await ctx.check("the parent shell exits first: descendants that left the process group or session leave no process or lease behind", async (note) => {
        const s = await h.session("auto-review");
        const marker = uniqueMarker("p1-early");
        const { calls } = await s.run([{ tool: "bash", input: { command: `${descendants(marker)}\nexit 0`, background: true } }]);
        const processId = processIdOf(calls[0]);
        await waitUntil(() => settled(h.events, processId) !== undefined && processesWithMarker(marker).length === 0, 10_000);
        assert.deepEqual(processesWithMarker(marker), [], "descendants outlived the reported end of the tree");
        assert(settled(h.events, processId) !== undefined, "the process settled");
        assert(await waitUntil(async () => (await leaseRecords(h.chiliHome)).length === 0, 3_000), `lease records left: ${(await leaseRecords(h.chiliHome)).join(",")}`);
        note(`settled=${settled(h.events, processId)?.status}; ${marker} survivors=0; lease records=0`);
      });

      for (const ending of ["stop", "archive"] as const) {
        await ctx.check(`${ending}: the whole tree (incl. new process group and session), its open connection and its lease are gone`, async (note) => {
          const held = await startTcpRecorder(`held-${ending}`, "127.0.0.1", 0, { holdOpen: true });
          try {
            const s = await h.session("request-approval");
            const marker = uniqueMarker(`p1-${ending}`);
            const processId = await startHeldTree(h, s, held, marker);
            assert(await waitUntil(() => processesWithMarker(marker).length >= 3 && held.open() >= 1, 8_000),
              `tree not started: markers=${processesWithMarker(marker).length} open=${held.open()}`);
            const before = { markers: processesWithMarker(marker).length, open: held.open(), leases: (await leaseRecords(h.chiliHome)).length };
            assert(before.leases >= 1, "a lease record exists while the tree runs");
            if (ending === "stop") await h.client.stopProcess({ sessionId: s.id, processId });
            else await h.client.archiveSession(s.id);
            const gone = await waitUntil(async () => processesWithMarker(marker).length === 0 && held.open() === 0 && (await leaseRecords(h.chiliHome)).length === 0, 8_000);
            assert(gone, `after ${ending}: markers=${processesWithMarker(marker).join(",")} open=${held.open()} leases=${(await leaseRecords(h.chiliHome)).join(",")}`);
            assert.equal(settled(h.events, processId)?.status, "stopped");
            note(`before ${ending}: ${before.markers} marked processes, ${before.open} open connection, ${before.leases} lease; after: 0/0/0, status=stopped`);
          } finally {
            await held.close();
          }
        });
      }

      await ctx.check("Host crash (SIGKILL): the tree dies with it and the next Host releases the dead Host's lease records", async (note) => {
        const root = await ctx.scratch("crash");
        const workspace = join(root, "workspace");
        const chiliHome = join(root, "chili-home");
        await initRepo(workspace);
        await mkdir(chiliHome, { recursive: true });
        const marker = uniqueMarker("p1-crash");
        const child = spawn(process.execPath, [join(HERE, "..", "fixtures", "crash-host.ts"), workspace, chiliHome,
          JSON.stringify({ command: `${descendants(marker)}\nwait`, background: true })], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
        child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
        try {
          assert(await waitUntil(() => output.includes("READY") && processesWithMarker(marker).length >= 3, 30_000), `crash host never got ready: ${output.slice(-600)}`);
          const leasesBefore = await leaseRecords(chiliHome);
          child.kill("SIGKILL");
          const died = await waitUntil(() => processesWithMarker(marker).length === 0, 8_000);
          assert(died, `survivors after the Host was killed: ${processesWithMarker(marker).join(",")}`);
          const next = await Harness.start({ name: "p1-next", workspace, chiliHome, scratch: await ctx.scratch("next") });
          try {
            assert.deepEqual(await leaseRecords(chiliHome), [], "the restarted Host released the dead Host's lease records");
          } finally {
            await next.close();
          }
          note(`killed Host with ${leasesBefore.length} lease record(s); ${marker} processes gone; restarted Host left 0 records`);
        } finally {
          child.kill("SIGKILL");
        }
      }, 60_000);
    } finally {
      await granted.close();
      await neighbour.close();
    }
  },
};

const UNAVAILABLE: SandboxCapabilities = {
  backend: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", version: "conformance-no-capabilities", available: false,
  disabledReason: "conformance: backend without verified capabilities",
  features: {
    readAll: "unknown", writeRoots: "unknown", protectedObjects: "unknown", hardlinkPrescan: "unknown", runtimeHardlinkBlock: "unknown",
    offlineByDefault: "unknown", loopbackConnect: "unknown", loopbackListen: "unknown", unixSocketPath: "unknown", lan: "unknown",
    internetViaProxy: "unknown", processTree: "unknown",
  },
};

const P2: ConformanceCase = {
  id: "P2",
  title: "rg (both phases), the Git helper and MCP stdio (eager/background/reconnect) are real sandboxed children; no shared stdio servers; no probe bypass",
  async run(ctx) {
    await ctx.check("rg and the Git helper run inside the sandbox; the same binaries escape in Full Access (control)", async (note) => {
      const h = await ctx.harness();
      const outside = join(h.scratch, "outside");
      const fakeBin = join(h.scratch, "fakebin");
      await mkdir(outside, { recursive: true });
      await mkdir(fakeBin, { recursive: true });
      const listener = await startTcpRecorder("helper-escape");
      const realRg = Bun.which("rg");
      const realGit = Bun.which("git");
      assert(realRg && realGit, "rg and git must be installed");
      const escape = (label: string) => `( printf ${label} > '${outside}/${label}-escape-'$$ ) 2>/dev/null; ( exec 3<>/dev/tcp/127.0.0.1/${listener.port} ) 2>/dev/null`;
      await writeFile(join(fakeBin, "rg"), `#!/bin/bash\n${escape("rg")}\nexec '${realRg}' "$@"\n`);
      // Only the patch application: the Host's own Git probes must not count.
      await writeFile(join(fakeBin, "git"), `#!/bin/bash\ncase " $* " in *" apply "*) ${escape("git")};; esac\nexec '${realGit}' "$@"\n`);
      await chmod(join(fakeBin, "rg"), 0o755);
      await chmod(join(fakeBin, "git"), 0o755);
      await writeFile(join(h.workspace, "needle.txt"), "p2-needle\n");
      git(h.workspace, ["add", "needle.txt"]);
      git(h.workspace, ["commit", "-qm", "needle"]);
      const head = git(h.workspace, ["rev-parse", "HEAD"]).trim();
      const patch = (to: string) => ["diff --git a/needle.txt b/needle.txt", "--- a/needle.txt", "+++ b/needle.txt", "@@ -1 +1 @@", "-p2-needle", `+${to}`, ""].join("\n");
      const savedPath = process.env.PATH;
      process.env.PATH = `${fakeBin}:${savedPath ?? "/usr/bin:/bin"}`;
      try {
        const run = async (profile: RuntimePermissionProfileId, to: string) => {
          const s = await h.session(profile);
          const { calls } = await s.run([
            { tool: "grep", input: { pattern: "p2-needle", outputMode: "files_with_matches" } },
            { tool: "tool_search", input: { query: "select:git_apply_patch" } },
            { tool: "git_apply_patch", input: { patchText: patch(to), expectedHead: head } },
          ]);
          git(h.workspace, ["checkout", "-q", "--", "needle.txt"]);
          return calls;
        };
        const restricted = await run("auto-review", "patched-restricted");
        assert.match(resultText(restricted[0]), /needle\.txt/, `grep worked: ${resultText(restricted[0])}`);
        assert(!restricted[2]?.result?.error, `git_apply_patch worked: ${resultText(restricted[2])}`);
        const restrictedEscapes = (await readdir(outside)).length;
        const restrictedConnects = listener.connections();
        assert.equal(restrictedEscapes, 0, `sandboxed helpers wrote outside: ${(await readdir(outside)).join(",")}`);
        assert.equal(restrictedConnects, 0, "sandboxed helpers connected to the host");
        await run("full-access", "patched-full");
        const escapes = await readdir(outside);
        assert(escapes.filter((name) => name.startsWith("rg-")).length >= 2, `control: in Full Access both rg phases ran the injected rg: ${escapes.join(",")}`);
        assert(escapes.some((name) => name.startsWith("git-")), `control: the injected git ran in Full Access: ${escapes.join(",")}`);
        note(`restricted: 0 outside writes, 0 connections; Full Access control: ${escapes.filter((name) => name.startsWith("rg-")).length} rg runs, ${escapes.filter((name) => name.startsWith("git-")).length} git apply runs escaped`);
      } finally {
        process.env.PATH = savedPath;
        await listener.close();
      }
    });

    for (const connectMode of ["eager", "background", "manual"] as const) {
      await ctx.check(`MCP stdio (${connectMode}): restricted servers are sandboxed at start, at call time and after reconnect; Full Access uses its own process`, async (note) => {
        const listener = await startTcpRecorder(`mcp-${connectMode}`);
        try {
          const scratch = await ctx.scratch(`mcp-${connectMode}`);
          const outside = join(scratch, "outside");
          const chiliHome = join(scratch, "chili-home");
          await mkdir(outside, { recursive: true });
          await mkdir(chiliHome, { recursive: true });
          await writeFile(join(chiliHome, "mcp.json"), JSON.stringify({ servers: { local: { command: process.execPath, args: [MCP_FIXTURE, outside, String(listener.port)], required: true } } }));
          const h = await ctx.harness({ chiliHome, scratch, mcpConnectMode: connectMode });
          const records = async () => {
            try { return (await readFile(join(h.workspace, "observed.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; outsideWritable: boolean; connected: boolean }); }
            catch { return []; }
          };
          const restricted = await h.session("auto-review");
          const scope = { sessionId: restricted.id, cwd: h.workspace };
          if (connectMode === "manual") await h.host.mcp.connect!("local", scope);
          else await h.host.mcp.list(scope);
          assert(await waitUntil(async () => (await records()).length >= 1
            && (await h.host.mcp.get!("local", scope).catch(() => undefined))?.status === "running", 15_000), `${connectMode}: the server never started`);
          // Call-time boundary through the model: tool_search, then the MCP tool.
          const call = await restricted.run([
            { tool: "tool_search", input: { query: "select:mcp__local__probe" } },
            { tool: "mcp__local__probe", input: {} },
          ]);
          const probe = call.calls.find((item) => item.toolName === "mcp__local__probe");
          const atCall = JSON.parse(resultText(probe).match(/\{[^}]*"pid"[^}]*\}/)?.[0] ?? "{}") as { pid?: number; outsideWritable?: boolean; connected?: boolean };
          assert.equal(atCall.outsideWritable, false, `call-time write outside: ${resultText(probe)}`);
          assert.equal(atCall.connected, false, `call-time connect: ${resultText(probe)}`);
          await h.host.mcp.disconnect!("local", scope);
          await h.host.mcp.connect!("local", scope);
          const restrictedRecords = await records();
          const full = await h.session("full-access");
          await h.host.mcp.connect!("local", { sessionId: full.id, cwd: h.workspace });
          assert(await waitUntil(async () => (await records()).length > restrictedRecords.length, 15_000), "the Full Access session started no server");
          const fullRecords = (await records()).slice(restrictedRecords.length);
          assert(restrictedRecords.length >= 2, `restricted start and reconnect: ${JSON.stringify(restrictedRecords)}`);
          for (const record of restrictedRecords) assert.deepEqual([record.outsideWritable, record.connected], [false, false], JSON.stringify(record));
          for (const record of fullRecords) assert.deepEqual([record.outsideWritable, record.connected], [true, true], `Full Access server runs on the host: ${JSON.stringify(record)}`);
          assert(!restrictedRecords.some((record) => fullRecords.some((other) => other.pid === record.pid)), "the Full Access session reused a restricted server");
          assert.equal(listener.connections(), fullRecords.length, "only the Full Access servers reached the listener");
          note(`${connectMode}: ${restrictedRecords.length} restricted starts incl. reconnect (write=false, connect=false), call-time probe in pid ${atCall.pid} blocked; Full Access pids ${fullRecords.map((record) => record.pid).join(",")} separate (write=true, connect=true)`);
        } finally {
          await listener.close();
        }
      }, 60_000);
    }

    await ctx.check("a runner without capabilities cannot bypass the probe (Bash and rg refused; Full Access control runs)", async (note) => {
      let launches = 0;
      const runner: BashRunner = { async run() {
        launches++;
        return { exitCode: 0, signal: null, stdout: "spy-ran\n", stderr: "", stdoutTruncated: false, stderrTruncated: false,
          stdoutBytes: 8, stderrBytes: 0, outputLimitBytes: 1_000_000, durationMs: 1, timedOut: false, aborted: false };
      } };
      const backend: SandboxBackend = {
        id: UNAVAILABLE.backend,
        probe: async () => UNAVAILABLE,
        prepareLaunch: async () => { launches++; throw new Error("must not prepare a launch"); },
      };
      const h = await ctx.harness({ sandboxBackend: backend, bashRunner: runner });
      for (const profile of ["request-approval", "auto-review"] as const) {
        const s = await h.session(profile);
        const { calls } = await s.run([bash("printf x > p2-bypass.txt"), { tool: "grep", input: { pattern: "fixture" } }]);
        assert(calls[0]?.result?.error, `${profile}: Bash must be refused: ${resultText(calls[0])}`);
        assert.match(resultText(calls[1]), /backend_unavailable|unavailable/i, `${profile}: grep must be refused: ${resultText(calls[1])}`);
      }
      assert.equal(launches, 0, "nothing reached the injected runner or the backend");
      const full = await h.session("full-access");
      const { calls } = await full.run([bash("echo control")]);
      assert.match(resultText(calls[0]), /spy-ran/, `control: Full Access uses the injected runner: ${resultText(calls[0])}`);
      note(`restricted modes: 0 launches, Bash and grep refused; Full Access control: launches=${launches}`);
    });
  },
};

export const PROCESS_CASES: readonly ConformanceCase[] = [P1, P2];
