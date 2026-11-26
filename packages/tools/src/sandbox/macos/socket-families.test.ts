/**
 * Session loopback (design §5 N4, decisions.md §8) opens TCP connects to this
 * host through an unfiltered `(allow network-outbound)` narrowed by denies.
 * These real-process cases pin that nothing else gets out: no kernel-control
 * (AF_SYSTEM), routing (AF_ROUTE) or raw-driver (AF_NDRV) socket, no ICMP, no
 * Unix datagram; and that the explicit `control-name-prefix` deny keeps
 * AF_SYSTEM connects closed even if `system-socket` were ever allowed.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SandboxNetworkPolicy, SandboxPolicy } from "../contract.js";
import { createMacOsSeatbeltBackend } from "./backend.js";

const suite = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? describe : describe.skip;
const backend = createMacOsSeatbeltBackend();
let toolDirectory = "";
let probe: string | undefined;

beforeAll(() => {
  if (process.platform !== "darwin") return;
  toolDirectory = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-sock-tool-")));
  const output = join(toolDirectory, "socket-probe");
  const compiled = spawnSync("/usr/bin/clang", ["-O1", "-o", output, join(import.meta.dir, "fixtures", "socket-probe.c")], { encoding: "utf8" });
  if (compiled.status === 0) probe = output;
  else console.warn(`socket families: clang unavailable, cases skipped: ${compiled.stderr}`);
});
afterAll(() => { if (toolDirectory) rmSync(toolDirectory, { recursive: true, force: true }); });

function policy(network: Partial<SandboxNetworkPolicy>): SandboxPolicy {
  return {
    filesystem: { readAll: true, denyRead: [], writeRoots: [], protectedObjects: [], protectedAncestors: [] },
    network: { loopback: [], unixSockets: [], lan: [], ...network },
  };
}
const sessionLoopback = (excludePorts: number[] = []) => policy({ sessionLoopback: { connect: true, listen: false, excludePorts } });

/** Runs `argv` under the compiled profile, optionally with extra rules appended (to model a future regression). */
async function runUnder(p: SandboxPolicy, argv: string[], edit: (profile: string) => string = (profile) => profile): Promise<string> {
  const prepared = await backend.prepareLaunch({ argv: ["/usr/bin/true"], cwd: "/", env: {}, policy: p });
  const args = [...prepared.args];
  const at = args.indexOf("-p");
  args[at + 1] = edit(args[at + 1]!);
  const result = spawnSync(prepared.executable, [...args.slice(0, args.indexOf("--")), "--", ...argv], { encoding: "utf8" });
  await prepared.cleanup();
  return `${result.stdout}${result.stderr}`;
}

const probeTest = (name: string, body: () => Promise<void>, timeout = 30_000): void => {
  test(name, async () => { if (probe) await body(); }, timeout);
};

suite("session loopback opens TCP connects only", () => {
  probeTest("AF_SYSTEM, AF_ROUTE and AF_NDRV sockets cannot be created; ICMP and Unix datagrams cannot be sent", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-sock-")));
    // A Unix datagram receiver outside the sandbox: it must receive nothing.
    const receiver = spawn("/usr/bin/perl", ["-MIO::Socket::UNIX", "-e", `my $s = IO::Socket::UNIX->new(Type => SOCK_DGRAM(), Local => "${root}/d.sock") or die; $SIG{ALRM} = sub { exit 0 }; alarm 3; $s->recv(my $buf, 16); print "RECEIVED\\n";`], { stdio: ["ignore", "pipe", "pipe"] });
    let received = "";
    receiver.stdout.on("data", (chunk: Buffer) => { received += chunk.toString(); });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const out = await runUnder(sessionLoopback(), ["/bin/sh", "-c", [
        `"${probe}" system-control com.apple.network.statistics`, `"${probe}" system-event`, `"${probe}" route`, `"${probe}" ndrv`,
        `"${probe}" icmp4 127.0.0.1`, `"${probe}" icmp6 ::1`, `"${probe}" unix-dgram "${root}/d.sock"`,
      ].join("; ")]);
      expect(out).toContain("socket(AF_SYSTEM,ctl) errno=1");
      expect(out).toContain("socket(AF_SYSTEM,event) errno=1");
      expect(out).toContain("socket(AF_ROUTE) errno=1");
      expect(out).toContain("socket(AF_NDRV) errno=1");
      expect(out).toContain("sendto(ICMP echo) errno=1");
      expect(out).toContain("sendto(ICMPv6 echo) errno=1");
      expect(out).not.toMatch(/recv\(ICMP(v6)? reply\) ok/u);
      expect(out).toContain("sendto(AF_UNIX dgram) errno=1");
      await new Promise((resolve) => receiver.once("close", resolve));
      expect(received).toBe("");
    } finally {
      receiver.kill();
      rmSync(root, { recursive: true, force: true });
    }
  });

  probeTest("the control-name deny keeps kernel-control connects closed even if system-socket were allowed", async () => {
    // Positive control: this machine lets an unprivileged process connect to ntstat at all.
    const host = spawnSync(probe!, ["system-control", "com.apple.network.statistics"], { encoding: "utf8" }).stdout;
    if (!host.includes("connect(AF_SYSTEM) ok")) return;
    const allowSockets = (profile: string) => `${profile}\n(allow system-socket)`;
    const withoutDeny = (profile: string) => allowSockets(profile.replace('(deny network-outbound (control-name-prefix ""))', ""));
    const argv = [probe!, "system-control", "com.apple.network.statistics"];
    // The gap: the unfiltered allow alone would admit it.
    expect(await runUnder(sessionLoopback(), argv, withoutDeny)).toContain("connect(AF_SYSTEM) ok");
    // With the deny it stays closed.
    expect(await runUnder(sessionLoopback(), argv, allowSockets)).toContain("connect(AF_SYSTEM) errno=1");
  });

  test("the extra deny does not weaken port exclusion: excluded port refused, other local ports reachable", async () => {
    const servers: Server[] = [];
    const received: number[] = [];
    const listen = () => new Promise<number>((resolve) => {
      const server = createServer((socket) => { received.push((server.address() as { port: number }).port); socket.destroy(); });
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
      servers.push(server);
    });
    try {
      const [open, excluded] = [await listen(), await listen()];
      const out = await runUnder(sessionLoopback([excluded]), ["/bin/bash", "-c",
        `( exec 9<>/dev/tcp/127.0.0.1/${open} ) 2>/dev/null && echo OPEN_OK; ( exec 9<>/dev/tcp/127.0.0.1/${excluded} ) 2>/dev/null && echo EXCLUDED_CONNECTED; ( exec 9<>/dev/tcp/192.0.2.1/80 ) 2>/dev/null || echo PUBLIC_REFUSED`]);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(out).toContain("OPEN_OK");
      expect(out).not.toContain("EXCLUDED_CONNECTED");
      expect(out).toContain("PUBLIC_REFUSED");
      expect(received).toEqual([open]);
    } finally {
      for (const server of servers) server.close();
    }
  });
});
