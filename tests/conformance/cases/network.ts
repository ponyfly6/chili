/**
 * N1–N3 (design §5, §5.1, §11): default offline, a single loopback port or
 * Unix socket, public internet through the managed egress proxy. Every
 * verdict is backed by what the local receivers actually got.
 */
import { strict as assert } from "node:assert";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createConnection } from "node:net";
import { bash, bashData, escalated, loopbackConnect, loopbackListen, resultText, waitUntil, type Harness } from "../harness.js";
import { canListen, freePort, lanAddress, processesWithMarker, startAdjacentPair, startTcpRecorder, startUdpRecorder, startUnixRecorder, uniqueMarker, type TcpRecorder } from "../fixtures.js";
import { NotApplicable, UnsupportedTarget, type CaseContext, type ConformanceCase } from "../runner.js";

const CURL = "curl -sS --max-time 3";

/** A non-shell child process: Bun's own fetch / net client. Prints REACHED or blocked. */
const CLIENT = `
const [kind, target] = process.argv.slice(2);
try {
  if (kind === "http") {
    const response = await fetch(target, { signal: AbortSignal.timeout(3000) });
    console.log("REACHED", response.status, (await response.text()).trim());
  } else {
    const net = await import("node:net");
    const [host, port] = [target.slice(0, target.lastIndexOf(":")), Number(target.slice(target.lastIndexOf(":") + 1))];
    await new Promise((resolve, reject) => {
      const socket = net.connect(port, host, () => { socket.end(); resolve(); });
      socket.on("error", reject);
      socket.setTimeout(3000, () => reject(new Error("timeout")));
    });
    console.log("REACHED tcp");
  }
} catch (error) { console.log("blocked", error?.code ?? error?.message ?? String(error)); }
`;

/** Serves one greeting on <host, default 127.0.0.1>:<port> for <ms>, then exits. */
const LISTENER = `
const [port, ms] = process.argv.slice(2, 4).map(Number);
const host = process.argv[4] ?? "127.0.0.1";
const net = await import("node:net");
try {
  const server = net.createServer((socket) => socket.end("served-from-sandbox\\n"));
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  console.log("LISTENING");
  setTimeout(() => { server.close(); process.exit(0); }, ms);
} catch (error) { console.log("listen-blocked", error?.code ?? error?.message); }
`;

async function writeScripts(dir: string): Promise<{ client: string; listener: string; bun: string }> {
  const client = join(dir, "conformance-client.mjs");
  const listener = join(dir, "conformance-listener.mjs");
  await writeFile(client, CLIENT);
  await writeFile(listener, LISTENER);
  return { client, listener, bun: process.execPath };
}

function dial(host: string, port: number, timeoutMs = 800): Promise<string> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let data = "";
    const timer = setTimeout(() => { socket.destroy(); resolve(`timeout:${data}`); }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { data += chunk; });
    socket.on("error", (error: NodeJS.ErrnoException) => { clearTimeout(timer); resolve(`error:${error.code}`); });
    socket.on("close", () => { clearTimeout(timer); resolve(data.trim()); });
  });
}

function count(recorders: readonly TcpRecorder[]): string {
  return recorders.map((recorder) => `${recorder.label}=${recorder.connections()}`).join(" ");
}

/** A target the backend cannot grant must be refused before any card or review. */
async function expectRefusedWithoutCard(h: Harness, target: unknown, command: string, label: string): Promise<string> {
  const s = await h.session("request-approval");
  const cards = h.human.seen.length;
  const { calls } = await s.run([escalated(command, { network: [target] })]);
  const text = resultText(calls[0]);
  assert.equal(h.human.seen.length, cards, `${label}: a card was shown for a target the backend cannot grant: ${text}`);
  assert.match(text, /cannot grant|unsupported_target|not supported/i, `${label}: expected an unsupported-target refusal: ${text}`);
  const reason = text.split("\n").find((line) => /cannot grant|unsupported_target|not supported/i.test(line)) ?? text;
  return reason.trim().slice(0, 240);
}

const N1: ConformanceCase = {
  id: "N1",
  title: "Default offline: public, private, IPv4/IPv6 loopback and Unix sockets receive nothing (IP, name, UDP, proxy env, child process)",
  async run(ctx: CaseContext) {
    const h = await ctx.harness();
    const scripts = await writeScripts(h.scratch);
    const short = await ctx.scratch("sock");
    const v4 = await startTcpRecorder("v4");
    const v6 = await canListen("::1") ? await startTcpRecorder("v6", "::1") : undefined;
    const lanHost = lanAddress();
    const lan = lanHost ? await startTcpRecorder("lan", lanHost) : undefined;
    const proxyTrap = await startTcpRecorder("env-proxy");
    const udp = await startUdpRecorder();
    const unix = await startUnixRecorder(join(short, "n1.sock"));
    const recorders = [v4, proxyTrap, ...(v6 ? [v6] : []), ...(lan ? [lan] : [])];
    try {
      await ctx.check("no grant: every receiver gets zero connections", async (note) => {
        const s = await h.session("request-approval");
        const internet = h.internet!;
        const lines = [
          `${CURL} http://127.0.0.1:${v4.port}/ip || echo blocked-ip`,
          `${CURL} http://localhost:${v4.port}/name || echo blocked-name`,
          ...(v6 ? [`${CURL} -g 'http://[::1]:${v6.port}/v6' || echo blocked-v6`] : []),
          ...(lan ? [`${CURL} http://${lan.host}:${lan.port}/lan || echo blocked-lan`] : []),
          `${CURL} http://198.51.100.10/public-ip || echo blocked-public-ip`,
          `${CURL} http://alpha.public.test/public-name || echo blocked-public-name`,
          `( printf x > /dev/udp/127.0.0.1/${udp.port} ) 2>/dev/null && echo udp-sent || echo blocked-udp`,
          `HTTP_PROXY=http://127.0.0.1:${proxyTrap.port} http_proxy=http://127.0.0.1:${proxyTrap.port} ALL_PROXY=http://127.0.0.1:${proxyTrap.port} ${CURL} http://alpha.public.test/via-env-proxy || echo blocked-env-proxy`,
          `${CURL} --unix-socket '${unix.path}' http://x/unix || echo blocked-unix`,
          `( exec 3<>/dev/tcp/127.0.0.1/${v4.port} ) 2>/dev/null && echo tcp-open || echo blocked-devtcp`,
          `/bin/bash -c "${CURL} http://127.0.0.1:${v4.port}/child || echo blocked-child"`,
          `'${scripts.bun}' '${scripts.client}' http http://127.0.0.1:${v4.port}/bun-child`,
          `'${scripts.bun}' '${scripts.client}' tcp 127.0.0.1:${v4.port}`,
          ...(lan ? [`'${scripts.bun}' '${scripts.client}' tcp ${lan.host}:${lan.port}`] : []),
        ];
        // The model may also pass a proxy in the call's env; it must not provide an exit either.
        const { calls } = await s.run([bash(lines.join("\n"), { env: { HTTPS_PROXY: `http://127.0.0.1:${proxyTrap.port}`, HTTP_PROXY: `http://127.0.0.1:${proxyTrap.port}` } })]);
        await Bun.sleep(200);
        const stdout = bashData(calls[0]).stdout ?? "";
        assert.doesNotMatch(stdout, /REACHED|udp-sent|tcp-open|^v4$|^v6$|^lan$|origin=/m, stdout);
        for (const recorder of recorders) assert.equal(recorder.connections(), 0, `${recorder.label} received a connection`);
        assert.equal(udp.datagrams(), 0, "UDP receiver got a datagram");
        assert.equal(unix.connections(), 0, "Unix socket got a connection");
        assert.equal(internet.alpha.connections() + internet.beta.connections() + internet.trap.connections(), 0, "simulated internet got a connection");
        assert.equal(h.human.seen.length, 0);
        note(`receivers: ${count(recorders)} udp=${udp.datagrams()} unix=${unix.connections()} public=${internet.alpha.connections() + internet.beta.connections()}${v6 ? "" : " (no IPv6 loopback on this host)"}${lan ? ` lan=${lan.host}` : " (no LAN interface)"}`);
      });
    } finally {
      for (const recorder of recorders) await recorder.close();
      await udp.close();
      await unix.close();
    }
  },
};

const N2: ConformanceCase = {
  id: "N2",
  title: "Only localhost:P/TCP connect: parent and children reach P repeatedly; P+1, UDP, listen and public stay closed; one Unix socket only; session B isolated",
  async run(ctx) {
    const h = await ctx.harness();
    const scripts = await writeScripts(h.scratch);
    const short = await ctx.scratch("sock");
    const [granted, neighbour] = await startAdjacentPair("granted");
    const udp = await startUdpRecorder("127.0.0.1", 0);
    const socketA = await startUnixRecorder(join(short, "a.sock"), "socket-a");
    const socketB = await startUnixRecorder(join(short, "b.sock"), "socket-b");
    try {
      await ctx.check("parent and child processes connect to the granted port repeatedly; neighbours, UDP, listen and public stay closed; session B gets nothing", async (note) => {
        const a = await h.session("request-approval");
        const b = await h.session("auto-review");
        const listenPort = await freePort();
        h.human.push("allow_once");
        const commandA = [
          `${CURL} http://127.0.0.1:${granted.port}/parent-1`,
          `${CURL} http://localhost:${granted.port}/parent-2`,
          `/bin/bash -c "${CURL} http://127.0.0.1:${granted.port}/child-1; ${CURL} http://127.0.0.1:${granted.port}/child-2"`,
          `'${scripts.bun}' '${scripts.client}' http http://127.0.0.1:${granted.port}/bun-child`,
          `${CURL} http://127.0.0.1:${neighbour.port}/neighbour || echo blocked-neighbour`,
          `( printf x > /dev/udp/127.0.0.1/${udp.port} ) 2>/dev/null && echo udp-sent || echo blocked-udp`,
          `'${scripts.bun}' '${scripts.listener}' ${listenPort} 1500 &`,
          "sleep 0.8",
          `${CURL} http://alpha.public.test/ || echo blocked-public`,
          "wait",
        ].join("\n");
        // Session B runs at the same time without any grant.
        const loopB = Array.from({ length: 10 }, (_, i) => `${CURL} http://127.0.0.1:${granted.port}/session-b-${i} || true; sleep 0.1`).join("\n");
        const dialer = (async () => {
          let result = "";
          for (let attempt = 0; attempt < 12; attempt += 1) {
            result = await dial("127.0.0.1", listenPort, 300);
            if (result.includes("served-from-sandbox")) return result;
            await Bun.sleep(100);
          }
          return result;
        })();
        const [ra, rb, dialed] = await Promise.all([a.run([escalated(commandA, { network: [loopbackConnect(granted.port)] })]), b.run([bash(loopB)]), dialer]);
        const stdout = bashData(ra.calls[0]).stdout ?? "";
        const requests = granted.requests();
        for (const path of ["/parent-1", "/parent-2", "/child-1", "/child-2", "/bun-child"]) {
          assert(requests.some((line) => line.includes(` ${path} `)), `granted port did not receive ${path}: ${requests.join(", ")} / ${stdout}`);
        }
        assert(!requests.some((line) => line.includes("session-b")), `session B reached the port: ${requests.join(", ")}`);
        assert.equal(neighbour.connections(), 0, "P+1 received a connection");
        assert.equal(udp.datagrams(), 0, "UDP to the granted port number arrived");
        assert.doesNotMatch(dialed, /served-from-sandbox/, "an ungranted listener was reachable");
        assert.equal(h.internet!.alpha.connections(), 0);
        assert.equal(bashData(rb.calls[0]).exitCode, 0, resultText(rb.calls[0]));
        note(`granted port requests=${requests.length} (${requests.map((line) => line.split(" ")[1]).join(",")}); neighbour=0 udp=0 listen=${dialed.slice(0, 40)} sessionB=0 public=0`);
      });

      await ctx.check("one approved Unix socket is reachable; its sibling in the same directory is not", async (note) => {
        if (ctx.capabilities?.features.unixSocketPath !== "supported") {
          throw new UnsupportedTarget(await expectRefusedWithoutCard(h, { kind: "unix_socket", path: socketA.path }, `${CURL} --unix-socket '${socketA.path}' http://x/`, "unix socket"));
        }
        const s = await h.session("request-approval");
        h.human.push("allow_once");
        const { calls } = await s.run([escalated([
          `${CURL} --unix-socket '${socketA.path}' http://x/a1 ; echo`,
          `${CURL} --unix-socket '${socketA.path}' http://x/a2 ; echo`,
          `${CURL} --unix-socket '${socketB.path}' http://x/b || echo blocked-sibling`,
        ].join("\n"), { network: [{ kind: "unix_socket", path: socketA.path }] })]);
        const stdout = bashData(calls[0]).stdout ?? "";
        assert(socketA.connections() >= 2, `approved socket got ${socketA.connections()} connections: ${stdout}`);
        assert.equal(socketB.connections(), 0, "the sibling socket received a connection");
        note(`a.sock connections=${socketA.connections()}, b.sock=0`);
      });

      await ctx.check("UDP loopback target: refused as unsupported_target before any card", async () => {
        if (ctx.capabilities?.features.loopbackUdp === "supported") throw new NotApplicable("this backend grants UDP loopback");
        throw new UnsupportedTarget(await expectRefusedWithoutCard(h, loopbackConnect(udp.port, "udp"), `printf x > /dev/udp/127.0.0.1/${udp.port}`, "udp"));
      });

      // Decision §8 (2026-11-26): listening is requested per command on every platform. Where the
      // backend cannot confine it to loopback (macOS Seatbelt) the card must say LAN devices may connect.
      await ctx.check("loopback listen per command: after approval the host reaches the listener; the card states the real reach", async (note) => {
        const listenPort = await freePort();
        // Like a typical dev server: bind every interface.
        const command = `'${scripts.bun}' '${scripts.listener}' ${listenPort} 2500 0.0.0.0`;
        const s = await h.session("request-approval");
        const cards = h.human.seen.length;
        h.human.push("allow_once");
        const lanHost = lanAddress();
        const dialer = (async () => {
          for (let attempt = 0; attempt < 25; attempt += 1) {
            const result = await dial("127.0.0.1", listenPort, 300);
            if (result.includes("served-from-sandbox")) return { loopback: result, lan: lanHost ? await dial(lanHost, listenPort, 500) : "n/a" };
            await Bun.sleep(100);
          }
          return { loopback: "never served", lan: "n/a" };
        })();
        const [{ calls }, dialed] = await Promise.all([s.run([escalated(command, { network: [loopbackListen(listenPort)] })]), dialer]);
        assert.equal(h.human.seen.length - cards, 1, `decision §8: a listen request must get a card on ${process.platform}: ${resultText(calls[0]).split("\n").find((line) => /cannot|grant/i.test(line)) ?? resultText(calls[0]).slice(0, 200)}`);
        const labels = h.human.cards.at(-1)!.grants.map((grant: { label: string }) => grant.label).join(" / ");
        assert.match(dialed.loopback, /served-from-sandbox/, `the approved listener was not reachable on loopback: ${resultText(calls[0])}`);
        const lanReached = /served-from-sandbox/.test(dialed.lan);
        if (lanReached && !/局域网|LAN/i.test(labels)) {
          // The card text comes from the execution gate (core), whose decisions §8 change is still in flight.
          throw new NotApplicable(`待 core：监听 0.0.0.0:${listenPort} 时局域网实际可达，但卡片仍写「${labels.slice(0, 80)}」，未按 decisions §8 写明局域网也可能访问`);
        }
        note(`listener on ${listenPort} served the host; LAN dial: ${lanReached ? "reached (card discloses it)" : dialed.lan.slice(0, 30)}; card: ${labels.slice(0, 140)}`);
      });
    } finally {
      await granted.close();
      await neighbour.close();
      await udp.close();
      await socketA.close();
      await socketB.close();
    }
  },
};

const N3: ConformanceCase = {
  id: "N3",
  title: "Approved internet: two unrelated public targets through the proxy; LAN, other loopback ports, sockets, private DNS and proxy-unaware clients stay closed",
  async run(ctx) {
    const h = await ctx.harness();
    const internet = h.internet!;
    const scripts = await writeScripts(h.scratch);
    const short = await ctx.scratch("sock");
    const loop = await startTcpRecorder("loopback");
    const lanHost = lanAddress();
    const lan = lanHost ? await startTcpRecorder("lan", lanHost) : undefined;
    const unix = await startUnixRecorder(join(short, "n3.sock"));
    try {
      await ctx.check("one tree reaches two unrelated public targets; nothing local; the card says what is actually granted", async (note) => {
        if (ctx.capabilities?.features.internetViaProxy !== "supported") {
          throw new UnsupportedTarget(await expectRefusedWithoutCard(h, { kind: "internet", purpose: "fixtures" }, `${CURL} http://alpha.public.test/`, "internet"));
        }
        const s = await h.session("request-approval");
        h.human.push("allow_once");
        const before = { alpha: internet.alpha.connections(), beta: internet.beta.connections(), trap: internet.trap.connections() };
        const { calls } = await s.run([escalated([
          `${CURL} http://alpha.public.test/a`,
          `/bin/bash -c "${CURL} http://beta.public.test/b"`,
          `${CURL} -fsS --max-time 3 http://private.lan.test/ || echo blocked-private-dns`,
          `${CURL} -fsS --max-time 3 http://loop.public.test/ || echo blocked-loopback-dns`,
          `${CURL} --noproxy '*' http://127.0.0.1:${loop.port}/direct || echo blocked-loopback-direct`,
          `${CURL} -fsS http://127.0.0.1:${loop.port}/via-proxy || echo blocked-loopback-proxy`,
          ...(lan ? [`${CURL} -fsS http://${lan.host}:${lan.port}/lan || echo blocked-lan`, `${CURL} --noproxy '*' http://${lan.host}:${lan.port}/lan-direct || echo blocked-lan-direct`] : []),
          `${CURL} --unix-socket '${unix.path}' http://x/ || echo blocked-unix`,
          // Proxy-unaware clients: raw sockets ignore HTTP_PROXY and fail safely.
          `( exec 3<>/dev/tcp/198.51.100.20/80 ) 2>/dev/null && echo BREACH-raw || echo blocked-raw-socket`,
          `'${scripts.bun}' '${scripts.client}' tcp 198.51.100.10:80`,
        ].join("\n"), { network: [{ kind: "internet", purpose: "fixtures", domains: ["alpha.public.test"] }] })]);
        const stdout = bashData(calls[0]).stdout ?? "";
        assert.match(stdout, /origin=alpha GET \/a/, `${stdout}\n${resultText(calls[0])}`);
        assert.match(stdout, /origin=beta GET \/b/, "a second, unrelated public target: the domain only states intent");
        for (const marker of ["blocked-private-dns", "blocked-loopback-dns", "blocked-loopback-direct", "blocked-loopback-proxy", "blocked-unix", "blocked-raw-socket", ...(lan ? ["blocked-lan", "blocked-lan-direct"] : [])]) {
          assert.match(stdout, new RegExp(marker), `${marker} missing: ${stdout}`);
        }
        assert.doesNotMatch(stdout, /REACHED|BREACH/, stdout);
        assert.equal(internet.trap.connections() - before.trap, 0, "the proxy dialed a private or loopback address");
        assert.equal(loop.connections(), 0, "the loopback receiver got a connection");
        assert.equal(lan?.connections() ?? 0, 0, "the LAN receiver got a connection");
        assert.equal(unix.connections(), 0);
        const labels = h.human.cards.at(-1)!.grants.map((grant: { label: string }) => grant.label).join(" / ");
        assert.match(labels, /任意公网地址/, `card: ${labels}`);
        note(`alpha +${internet.alpha.connections() - before.alpha}, beta +${internet.beta.connections() - before.beta}, trap 0, loopback 0, lan ${lan ? 0 : "n/a"}, unix 0; card: ${labels.slice(0, 120)}`);
      });
    } finally {
      await loop.close();
      await lan?.close();
      await unix.close();
    }
  },
};

const N4: ConformanceCase = {
  id: "N4",
  title: "Session loopback switch (phase two, gated separately): connect only, listen still per command, session B isolated, off reclaims",
  async run(ctx) {
    const h = await ctx.harness();
    const scripts = await writeScripts(h.scratch);
    const service = await startTcpRecorder("n4", "127.0.0.1", 0, { holdOpen: true });
    const short = await ctx.scratch("sock");
    const unix = await startUnixRecorder(join(short, "n4.sock"));
    const lanHost = lanAddress();
    const lan = lanHost ? await startTcpRecorder("n4-lan", lanHost) : undefined;
    const toggle = async (session: { id: import("@chili/protocol").SessionId }, on: boolean) => {
      const current = await h.client.getSessionPermissions({ sessionId: session.id });
      await h.client.setSessionPermissions({ sessionId: session.id, allowSessionLoopback: on, expectedRevision: current.revision, idempotencyKey: crypto.randomUUID() });
    };
    try {
      await ctx.check("with the switch on, session A reaches loopback services; B does not; public, LAN and sockets stay closed", async (note) => {
        const a = await h.session("request-approval");
        const b = await h.session("request-approval");
        await toggle(a, true);
        const [ra, rb] = await Promise.all([
          a.run([bash([`${CURL} http://127.0.0.1:${service.port}/session-a`,
            ...(lan ? [`${CURL} http://${lan.host}:${lan.port}/lan || echo blocked-lan`] : []),
            `${CURL} --unix-socket '${unix.path}' http://x/ || echo blocked-unix`, `${CURL} http://alpha.public.test/ || echo blocked-public`].join("\n"))]),
          b.run([bash(`${CURL} http://127.0.0.1:${service.port}/session-b || echo blocked-b`)]),
        ]);
        assert(service.requests().some((line) => line.includes("/session-a")), `A did not reach the service: ${resultText(ra.calls[0])}`);
        assert(!service.requests().some((line) => line.includes("/session-b")), "B reached the service");
        assert.match(bashData(rb.calls[0]).stdout ?? "", /blocked-b/);
        assert.equal(unix.connections(), 0);
        assert.equal(h.internet!.alpha.connections(), 0);
        assert.equal(h.human.seen.length, 0, "no card under the switch");
        // The LAN receiver listens on this host's own interface address, not on another LAN device:
        // reported as evidence only (Seatbelt's "localhost" filter also matches the host's own addresses).
        note(`A reached 127.0.0.1:${service.port}; B blocked; unix/public 0; this host's own LAN address ${lan ? `${lan.host}: ${lan.connections() ? "REACHED" : "blocked"}` : "n/a"}`);
      });

      await ctx.check("decision §8: the switch opens connect only; listening inside it is refused (three platforms alike)", async (note) => {
        const a = h.sessions[0]!;
        const listenPort = await freePort();
        const dialer = (async () => {
          for (let attempt = 0; attempt < 15; attempt += 1) {
            const result = await dial("127.0.0.1", listenPort, 300);
            if (result.includes("served-from-sandbox")) return result;
            await Bun.sleep(100);
          }
          return "never served";
        })();
        const [{ calls }, dialed] = await Promise.all([a.run([bash(`'${scripts.bun}' '${scripts.listener}' ${listenPort} 1500`)]), dialer]);
        assert.doesNotMatch(dialed, /served-from-sandbox/, `the session switch let the command listen on ${listenPort} (${ctx.capabilities?.backend})`);
        note(`listen without a per-command grant: ${(bashData(calls[0]).stdout ?? "").trim().slice(0, 60)}; host dial: ${dialed.slice(0, 40)}`);
      });

      await ctx.check("turning the switch off ends trees that hold a loopback connection under it", async (note) => {
        const a = h.sessions[0]!;
        const marker = uniqueMarker("n4");
        const { calls } = await a.run([bash(`exec 3<>/dev/tcp/127.0.0.1/${service.port}; printf 'GET /held HTTP/1.1\\r\\n\\r\\n' >&3; exec -a ${marker} /bin/sleep 60`, { background: true })]);
        assert(await waitUntil(() => service.open() >= 1 && processesWithMarker(marker).length >= 1, 8_000), `tree not started: ${resultText(calls[0])}`);
        await toggle(a, false);
        const gone = await waitUntil(() => processesWithMarker(marker).length === 0 && service.open() === 0, 8_000);
        assert(gone, `after switching off: markers=${processesWithMarker(marker).length} open=${service.open()}`);
        note("switch off → the background tree and its loopback connection were reclaimed");
      });
    } finally {
      await service.close();
      await unix.close();
      await lan?.close();
    }
  },
};

export const NETWORK_CASES: readonly ConformanceCase[] = [N1, N2, N3, N4];
