import { createSocket } from "node:dgram";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { CHILI_CONTROL_PORT_POOL, CHILI_DEFAULT_RUNTIME_PORT, reserveHostOwnedPort } from "@chili/core";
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
  /** Everything the review model was sent. */
  reviews: string[];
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
  const reviews: string[] = [];
  const host = await createChiliHost({ cwd, chiliHome: join(root, "home"), model: "fake", modelRouter: model, permissionProfile: "auto-review",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, onEvent: (event) => { events.push(event); },
    // Anything that escalates is denied: only the session loopback switch can open local services here.
    reviewerModelRouter: { async *stream(input) {
      reviews.push(JSON.stringify(input.messages));
      yield { type: "text_delta", text: JSON.stringify({ decision: "deny", reason: "fixture" }) };
      yield { type: "finish", reason: "stop" };
    } } });
  try {
    await run({
      host, events, reviews,
      async bash(sessionId, input) {
        const before = events.length;
        pending.set(sessionId, [input]);
        // A reclaimed background process reports back to its conversation; wait for that turn to finish first.
        for (let attempt = 0; ; attempt++) {
          try { await host.service.submitPrompt({ sessionId, text: "run it" }); break; } catch (error) {
            if (!(error instanceof Error && error.name === "RuntimeBusyError") || attempt >= 100) throw error;
            await Bun.sleep(50);
          }
        }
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

/**
 * One socket operation, reported as one JSON line. The script is a file, so a
 * quoting or syntax error cannot pass for a refusal: callers require the line.
 * Whether anything arrived is judged by the receivers, never by error text.
 */
const PROBE_SOURCE = String.raw`import json, socket, sys
kind = sys.argv[1]
target = sys.argv[2] if len(sys.argv) > 2 else ""
def address(value):
    host, port = value.rsplit(":", 1)
    return host.strip("[]"), int(port)
result = {"kind": kind}
try:
    if kind in ("tcp4", "tcp6"):
        s = socket.socket(socket.AF_INET if kind == "tcp4" else socket.AF_INET6, socket.SOCK_STREAM)
        s.settimeout(3)
        s.connect(address(target))
    elif kind in ("udp4", "udp6"):
        s = socket.socket(socket.AF_INET if kind == "udp4" else socket.AF_INET6, socket.SOCK_DGRAM)
        s.sendto(b"probe", address(target))
    elif kind == "unix":
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(3)
        s.connect(target)
    elif kind == "afsystem":
        s = socket.socket(socket.AF_SYSTEM, socket.SOCK_DGRAM, socket.SYSPROTO_CONTROL)
        s.connect("com.apple.network.statistics")
    elif kind == "families":
        created = set()
        for family in range(1, 50):
            for type in (socket.SOCK_STREAM, socket.SOCK_DGRAM, socket.SOCK_RAW):
                try:
                    socket.socket(family, type, 0).close()
                    created.add(family)
                except OSError:
                    pass
        result["families"] = sorted(created)
    else:
        raise SystemExit("unknown probe " + kind)
    result["outcome"] = "reached"
except OSError as error:
    result["outcome"] = "refused"
    result["errno"] = error.errno
print("PROBE " + json.dumps(result))
`;

interface ProbeResult { kind: string; outcome: "reached" | "refused"; errno?: number; families?: number[] }

function parseProbe(output: string): ProbeResult {
  const line = output.split("\n").find((candidate) => candidate.startsWith("PROBE "));
  if (!line) throw new Error(`the probe did not run: ${output.slice(0, 500)}`);
  return JSON.parse(line.slice("PROBE ".length)) as ProbeResult;
}

/** Counts what actually arrives: connections for TCP and Unix sockets, datagrams for UDP. */
interface Receiver { port: number; count(): number; close(): void }

async function tcpReceiver(host: string, port = 0): Promise<Receiver> {
  let count = 0;
  const server = createServer((socket) => { count++; socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"); });
  const bound = await listen(server, port, host);
  return { port: bound, count: () => count, close: () => server.close() };
}

async function udpReceiver(type: "udp4" | "udp6"): Promise<Receiver> {
  let count = 0;
  const socket = createSocket({ type, ...(type === "udp6" ? { ipv6Only: true } : {}) });
  socket.on("message", () => { count++; });
  await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.bind(0, type === "udp4" ? "127.0.0.1" : "::1", () => resolve()); });
  return { port: socket.address().port, count: () => count, close: () => socket.close() };
}

async function settle(): Promise<void> { await Bun.sleep(300); }

const curl = (url: string) => ({ command: `curl -s -o /dev/null --max-time 3 -w 'code=%{http_code}' ${url}` });
const reached = (result: { output: string }) => /code=200/u.test(result.output);

macOsTest("N4 (macOS, real Seatbelt): only session A connects to local services; Chili's ports, LAN, internet and sockets stay closed; off reclaims", async () => {
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("local service") });
  const service6 = await tcpReceiver("::1");
  const owned = await tcpReceiver("127.0.0.1");
  const owned6 = await tcpReceiver("::1");
  // Chili's reserved ranges, which nothing has to listen on or register to stay closed (4th review §1, §2).
  const reserved = (await Promise.all([CHILI_DEFAULT_RUNTIME_PORT, CHILI_CONTROL_PORT_POOL.start + CHILI_CONTROL_PORT_POOL.size - 1, egressProxyPoolPorts().at(-1)!]
    .map((port) => tcpReceiver("127.0.0.1", port).catch(() => undefined)))).filter((receiver): receiver is Receiver => receiver !== undefined);
  const udp4 = await udpReceiver("udp4");
  const udp6 = await udpReceiver("udp6");
  const socketDir = await realpath(await mkdtemp(join(tmpdir(), "chili-loopback-sock-")));
  let unixConnections = 0;
  const unix = createServer((socket) => { unixConnections++; socket.end("hi"); });
  await new Promise<void>((resolve) => unix.listen(join(socketDir, "s.sock"), resolve));
  try {
    await withHarness(async ({ host, bash, loopback, events, reviews }, root) => {
      const probePath = join(root, "probe.py");
      await writeFile(probePath, PROBE_SOURCE);
      const probe = async (sessionId: SessionId, kind: string, target = "") =>
        parseProbe((await bash(sessionId, { command: `python3 '${probePath}' ${kind} '${target}'` })).output);
      const outside = (kind: string, target = "") =>
        parseProbe(Bun.spawnSync(["python3", probePath, kind, target], { stdout: "pipe", stderr: "pipe" }).stdout.toString());
      const releases = [owned.port, owned6.port].map((port) => reserveHostOwnedPort(port, { chiliHome: join(root, "home"), purpose: "test" }));
      try {
        const a = (await host.service.createSession()).sessionId;
        const b = (await host.service.createSession()).sessionId;
        // Default off, and only the session that asked for it changes.
        expect((await host.permissions.getSession(a)).allowSessionLoopback).toBe(false);
        await loopback(a, true);
        // Decisions §8: connections only, the same scope on every platform. The two test listeners registered
        // outside Chili's reserved ranges are named as a warning (4th review §1).
        const scope = (await host.permissions.getSession(a)).sessionLoopback;
        expect(scope).toMatchObject({ connect: true, listen: false, warning: expect.stringContaining(String(owned.port)) });
        expect(scope).not.toHaveProperty("note");
        expect((await host.permissions.getSession(b)).allowSessionLoopback).toBe(false);
        expect(host.permissions.get()).not.toHaveProperty("allowSessionLoopback");

        // Positive: A reaches local services over IPv4 and IPv6 (::1); B reaches neither.
        expect(reached(await bash(a, curl(`http://127.0.0.1:${service.port}/`)))).toBe(true);
        expect(reached(await bash(a, curl(`http://localhost:${service.port}/`)))).toBe(true);
        expect(await probe(a, "tcp6", `[::1]:${service6.port}`)).toMatchObject({ outcome: "reached" });
        await settle();
        expect(service6.count()).toBe(1);
        expect(reached(await bash(b, curl(`http://127.0.0.1:${service.port}/`)))).toBe(false);
        expect(await probe(b, "tcp6", `[::1]:${service6.port}`)).toMatchObject({ outcome: "refused" });
        await settle();
        expect(service6.count()).toBe(1);

        // Chili's own listeners (IPv4 and IPv6) and its reserved ranges receive no connection from A.
        for (const receiver of [owned, ...reserved]) expect(await probe(a, "tcp4", `127.0.0.1:${receiver.port}`)).toMatchObject({ outcome: "refused" });
        expect(await probe(a, "tcp6", `[::1]:${owned6.port}`)).toMatchObject({ outcome: "refused" });
        await settle();
        for (const receiver of [owned, owned6, ...reserved]) expect(receiver.count()).toBe(0);

        // UDP (IPv4 and IPv6) and Unix sockets: the receivers prove reachable from outside, and get nothing from A.
        expect(outside("udp4", `127.0.0.1:${udp4.port}`)).toMatchObject({ outcome: "reached" });
        expect(outside("udp6", `[::1]:${udp6.port}`)).toMatchObject({ outcome: "reached" });
        expect(outside("unix", join(socketDir, "s.sock"))).toMatchObject({ outcome: "reached" });
        await settle();
        expect([udp4.count(), udp6.count(), unixConnections]).toEqual([1, 1, 1]);
        expect(await probe(a, "udp4", `127.0.0.1:${udp4.port}`)).toMatchObject({ outcome: "refused" });
        expect(await probe(a, "udp6", `[::1]:${udp6.port}`)).toMatchObject({ outcome: "refused" });
        expect(await probe(a, "unix", join(socketDir, "s.sock"))).toMatchObject({ outcome: "refused" });
        await settle();
        expect([udp4.count(), udp6.count(), unixConnections]).toEqual([1, 1, 1]);

        // LAN and public internet have no local receiver: the sandbox refuses the connect itself (EPERM), so no packet leaves.
        for (const target of ["10.255.255.1:80", "198.51.100.7:80"]) {
          expect(await probe(a, "tcp4", target)).toEqual({ kind: "tcp4", outcome: "refused", errno: 1 });
        }
        expect(await probe(a, "udp4", "198.51.100.7:53")).toEqual({ kind: "udp4", outcome: "refused", errno: 1 });

        // Other socket families (AF_SYSTEM kernel controls, routing sockets, …): usable outside, not even creatable in A.
        expect(outside("afsystem")).toMatchObject({ outcome: "reached" });
        expect(await probe(a, "afsystem")).toEqual({ kind: "afsystem", outcome: "refused", errno: 1 });
        expect(outside("families").families).toEqual(expect.arrayContaining([17, 32]));
        expect((await probe(a, "families")).families!.every((family) => [1, 2, 30].includes(family))).toBe(true);

        // Listening is not part of session loopback (decisions §8: a listener is a per-command request).
        const listener = await bash(a, { command: `python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(); print('LISTEN', 'OK')"` });
        expect(listener.output).not.toContain("LISTEN OK");
        // That request is reviewable on macOS (no longer unsupported_target), and the reviewer sees the decided text.
        const asked = reviews.length;
        const devServer = await bash(a, { command: "python3 -m http.server 5199 --bind 127.0.0.1", sandbox_permissions: "require_escalated",
          justification: "start the dev server", permission_targets: { network: [{ kind: "loopback", protocol: "tcp", port: 5199, operation: "listen" }], write: [] } });
        expect(devServer.status).not.toBe("completed");
        expect(reviews.length).toBeGreaterThan(asked);
        expect(reviews.slice(asked).join("\n")).toContain("启动开发服务器并监听 5199 端口；如果服务绑定所有网卡，局域网设备也可能访问");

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
        expect(await probe(a, "tcp6", `[::1]:${service6.port}`)).toMatchObject({ outcome: "refused" });

        // Ending the conversation reclaims it as well.
        await loopback(a, true);
        const before = events.length;
        await bash(a, { command: `while true; do curl -s -o /dev/null http://127.0.0.1:${service.port}/; sleep 0.2; done`, background: true });
        await host.service.archiveSession(a);
        for (let attempt = 0; attempt < 200 && !events.slice(before).some((event) => event.type === "process.settled"); attempt++) await Bun.sleep(10);
        expect(events.slice(before).find((event) => event.type === "process.settled")).toMatchObject({ payload: { status: "stopped" } });
      } finally { for (const release of releases) release(); }
    });
  } finally {
    service.stop(true);
    for (const receiver of [service6, owned, owned6, udp4, udp6, ...reserved]) receiver.close();
    unix.close();
    await rm(socketDir, { recursive: true, force: true });
  }
}, 90_000);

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
