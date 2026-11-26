import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { reserveHostOwnedPort } from "@chili/core";
import type { ModelRouter } from "@chili/core";
import type { ChiliEvent, SessionId } from "@chili/protocol";
import { createChiliHost, type ChiliHost } from "./host.js";
import { egressProxyPoolPorts } from "./egress-proxy/manager.js";

/**
 * Acceptance N4 (design §5, §11, §12 K): session loopback opens local services
 * to one root conversation only, never Chili's own ports, the egress proxy
 * pool, LAN, public internet or Unix sockets, and turning it off (or ending
 * the conversation) reclaims the process trees that depended on it.
 */
const macOsTest = process.platform === "darwin" ? test : test.skip;
const linuxTest = process.platform === "linux" ? test : test.skip;

function listen(server: Server, port = 0, host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve((server.address() as { port: number }).port));
  });
}

interface Harness {
  host: ChiliHost;
  events: ChiliEvent[];
  /** Runs one Bash call in a conversation and returns its finished payload. */
  bash(sessionId: SessionId, input: Record<string, unknown>): Promise<{ status: string; output: string }>;
  loopback(sessionId: SessionId, enabled: boolean): Promise<void>;
}

async function withHarness(run: (harness: Harness, root: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-session-loopback-")));
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const pending = new Map<SessionId, Array<Record<string, unknown>>>();
  const model: ModelRouter = { async *stream(input) {
    const next = pending.get(input.sessionId)?.shift();
    if (!next) { yield { type: "text_delta", text: "ok" }; yield { type: "finish", reason: "stop" }; return; }
    yield { type: "tool_call", name: "bash", input: next };
    yield { type: "finish", reason: "tool_use" };
  } };
  const events: ChiliEvent[] = [];
  const host = await createChiliHost({ cwd, chiliHome: join(root, "home"), model: "fake", modelRouter: model, permissionProfile: "auto-review",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, onEvent: (event) => { events.push(event); },
    // Anything that escalates is denied: only the session loopback switch can open local services here.
    reviewerModelRouter: { async *stream() {
      yield { type: "text_delta", text: JSON.stringify({ decision: "deny", reason: "fixture" }) };
      yield { type: "finish", reason: "stop" };
    } } });
  try {
    await run({
      host, events,
      async bash(sessionId, input) {
        const before = events.length;
        pending.set(sessionId, [input]);
        await host.service.submitPrompt({ sessionId, text: "run it" });
        const finished = events.slice(before).find((event) => event.type === "tool.call_finished");
        if (finished?.type !== "tool.call_finished") throw new Error("no tool call finished");
        return { status: finished.payload.status, output: `${finished.payload.output ?? ""}${finished.payload.error ?? ""}` };
      },
      async loopback(sessionId, enabled) {
        const current = await host.permissions.getSession(sessionId);
        await host.permissions.setSessionLoopback(sessionId, enabled, { expectedRevision: current.revision!, idempotencyKey: crypto.randomUUID() });
      },
    }, root);
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}

/** Connects or sends once and reports whether the sandbox refused it. */
const PROBE = [
  "import socket, sys",
  "kind, target = sys.argv[1], sys.argv[2]",
  "try:",
  "    if kind == 'unix':",
  "        s = socket.socket(socket.AF_UNIX); s.connect(target)",
  "    else:",
  "        host, port = target.rsplit(':', 1)",
  "        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM if kind == 'tcp' else socket.SOCK_DGRAM); s.settimeout(2)",
  "        s.connect((host, int(port))) if kind == 'tcp' else s.sendto(b'x', (host, int(port)))",
  "    print('reached')",
  "except PermissionError: print('denied')",
  "except Exception as error: print('other', type(error).__name__)",
].join("\n");

const curl = (url: string) => ({ command: `curl -s -o /dev/null --max-time 3 -w 'code=%{http_code}' ${url}` });
const reached = (result: { output: string }) => /code=200/u.test(result.output);

macOsTest("N4 (macOS, real Seatbelt): only session A connects to local services; Chili's ports, LAN, internet and sockets stay closed; off reclaims", async () => {
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("local service") });
  const owned = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("chili") });
  const pool = createServer((socket) => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"));
  const poolPort = await listen(pool, egressProxyPoolPorts().at(-1)).catch(() => undefined);
  const socketDir = await realpath(await mkdtemp(join(tmpdir(), "chili-loopback-sock-")));
  const unix = createServer((socket) => socket.end("hi"));
  await new Promise<void>((resolve) => unix.listen(join(socketDir, "s.sock"), resolve));
  try {
    await withHarness(async ({ host, bash, loopback, events }, root) => {
      const release = reserveHostOwnedPort(owned.port!, { chiliHome: join(root, "home"), purpose: "test" });
      try {
        const a = (await host.service.createSession()).sessionId;
        const b = (await host.service.createSession()).sessionId;
        // Default off, and only the session that asked for it changes.
        expect((await host.permissions.getSession(a)).allowSessionLoopback).toBe(false);
        await loopback(a, true);
        expect(await host.permissions.getSession(a)).toMatchObject({ allowSessionLoopback: true,
          sessionLoopback: { connect: true, listen: false, note: "macOS 上暂不包含监听端口" } });
        expect((await host.permissions.getSession(b)).allowSessionLoopback).toBe(false);
        expect(host.permissions.get()).not.toHaveProperty("allowSessionLoopback");

        expect(reached(await bash(a, curl(`http://127.0.0.1:${service.port}/`)))).toBe(true);
        expect(reached(await bash(a, curl(`http://localhost:${service.port}/`)))).toBe(true);
        expect(reached(await bash(b, curl(`http://127.0.0.1:${service.port}/`)))).toBe(false);
        // Chili's own listeners and the egress proxy pool stay unreachable.
        expect(reached(await bash(a, curl(`http://127.0.0.1:${owned.port}/`)))).toBe(false);
        if (poolPort) expect(reached(await bash(a, curl(`http://127.0.0.1:${poolPort}/`)))).toBe(false);
        // LAN, public internet, UDP and Unix sockets stay closed: the sandbox refuses them outright (no packet leaves).
        for (const target of ["tcp 10.255.255.1:80", "tcp 198.51.100.7:80", "udp 127.0.0.1:9", "udp 198.51.100.7:53", `unix ${join(socketDir, "s.sock")}`]) {
          expect((await bash(a, { command: `python3 -c ${JSON.stringify(PROBE)} ${target}` })).output).toContain("denied");
        }
        // Listening is not part of session loopback on macOS.
        const listener = await bash(a, { command: `python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(); print('LISTEN', 'OK')"` });
        expect(listener.output).not.toContain("LISTEN OK");

        // A background tree started with the switch on depends on it; turning it off reclaims it before reporting.
        const poll = await bash(a, { command: `while true; do curl -s -o /dev/null http://127.0.0.1:${service.port}/; sleep 0.2; done`, background: true });
        expect(poll.status).toBe("completed");
        const started = events.find((event) => event.type === "process.snapshot"
          && event.payload.processes.some((process) => process.leaseSummary?.sessionLoopback));
        expect(started).toBeDefined();
        await loopback(a, false);
        const settled = events.find((event) => event.type === "process.settled" && event.payload.leaseSummary?.sessionLoopback);
        expect(settled?.type === "process.settled" && settled.payload.status).toBe("stopped");
        expect(reached(await bash(a, curl(`http://127.0.0.1:${service.port}/`)))).toBe(false);

        // Ending the conversation reclaims it as well.
        await loopback(a, true);
        const before = events.length;
        await bash(a, { command: `while true; do curl -s -o /dev/null http://127.0.0.1:${service.port}/; sleep 0.2; done`, background: true });
        await host.service.archiveSession(a);
        for (let attempt = 0; attempt < 200 && !events.slice(before).some((event) => event.type === "process.settled"); attempt++) await Bun.sleep(10);
        expect(events.slice(before).find((event) => event.type === "process.settled")).toMatchObject({ payload: { status: "stopped" } });
      } finally { release(); }
    });
  } finally {
    service.stop(true); owned.stop(true); pool.close(); unix.close();
    await rm(socketDir, { recursive: true, force: true });
  }
}, 60_000);

linuxTest("N4 (Linux, bwrap): session loopback connects to loopback for session A only; listening stays refused", async () => {
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("local service") });
  try {
    await withHarness(async ({ host, bash, loopback }) => {
      const a = (await host.service.createSession()).sessionId;
      const b = (await host.service.createSession()).sessionId;
      await loopback(a, true);
      expect(await host.permissions.getSession(a)).toMatchObject({ allowSessionLoopback: true, sessionLoopback: { connect: true, listen: false } });
      expect(reached(await bash(a, curl(`http://127.0.0.1:${service.port}/`)))).toBe(true);
      expect(reached(await bash(b, curl(`http://127.0.0.1:${service.port}/`)))).toBe(false);
      // Decisions §8: the switch does not include listening; that needs its own per-command request.
      const listener = await bash(a, { command: `python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(); print('LISTEN', 'OK')"` });
      expect(listener.output).not.toContain("LISTEN OK");
      expect(reached(await bash(a, curl("http://198.51.100.7/")))).toBe(false);
      await loopback(a, false);
      expect(reached(await bash(a, curl(`http://127.0.0.1:${service.port}/`)))).toBe(false);
    });
  } finally { service.stop(true); }
}, 60_000);
