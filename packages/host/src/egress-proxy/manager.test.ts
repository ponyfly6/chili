import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { isPublicAddress, parseIpLiteral } from "./address-policy.js";
import type { EgressResolver } from "./admission.js";
import type { EgressConnectionRecord, EgressProxyLimits } from "./connection.js";
import { directConnector, type EgressUpstreamConnector } from "./connector.js";
import {
  createEgressProxyManager,
  EgressProxyError,
  type EgressProxyManager,
  type EgressProxyManagerOptions,
} from "./manager.js";
import {
  connectTcp,
  openConnectTunnel,
  probeConnect,
  proxyExchange,
  readHttpResponse,
  socks5Connect,
  startOrigin,
  startRecorder,
  startTrap,
  tunnelRequest,
  waitFor,
  waitForClose,
  type OriginServer,
  type TrapServer,
} from "./test-harness.js";

/**
 * Real sockets on 127.0.0.1 only. "Public" destinations are addresses from the
 * documentation blocks (198.51.100.0/24, 2001:db8::/32) that the test marks as
 * public and maps to local origin servers; every other dial lands on a trap
 * listener, so any connection to a non-public address is observable.
 */

const PUBLIC_A = "198.51.100.10";
const PUBLIC_B = "198.51.100.20";
const PUBLIC_A6 = "2001:db8::10";
/** A third simulated public address, outside the "local" networks some tests inject. */
const PUBLIC_C = "203.0.113.30";

const PRIVATE_TARGETS = [
  "127.0.0.1",
  "10.1.2.3",
  "192.168.1.20",
  "169.254.169.254",
  "100.64.0.9",
  "::1",
  "fe80::1",
  "::ffff:10.0.0.1",
  "fc00::1",
] as const;

interface Fixture {
  originA: OriginServer;
  originB: OriginServer;
  trap: TrapServer;
  dials: string[];
  records: EgressConnectionRecord[];
  answers: Map<string, string[] | (() => string[])>;
  resolverCalls: Map<string, number>;
  manager: EgressProxyManager;
}

let fixture: Fixture;
let extraManagers: EgressProxyManager[] = [];

async function createFixture(limits: Partial<EgressProxyLimits> = {}, extra: Partial<EgressProxyManagerOptions> = {}): Promise<Fixture> {
  const originA = await startOrigin("A", { redirectTo: "http://private.redirect.test/landing" });
  const originB = await startOrigin("B");
  const trap = await startTrap();
  const simulated = new Map<string, number>([[PUBLIC_A, originA.port], [PUBLIC_B, originB.port], [PUBLIC_A6, originA.port], [PUBLIC_C, originB.port]]);
  const dials: string[] = [];
  const records: EgressConnectionRecord[] = [];
  const answers = new Map<string, string[] | (() => string[])>([
    ["alpha.public.test", [PUBLIC_A]],
    ["beta.public.test", [PUBLIC_B]],
    ["v6.public.test", [PUBLIC_A6]],
    ["gamma.public.test", [PUBLIC_C]],
    ["mixed.public.test", ["10.0.0.7", "::1", PUBLIC_B]],
    ["private.redirect.test", ["10.20.30.40"]],
  ]);
  PRIVATE_TARGETS.forEach((address, index) => answers.set(`private-${index}.evil.test`, [address]));
  const resolverCalls = new Map<string, number>();
  const resolver: EgressResolver = async (host) => {
    resolverCalls.set(host, (resolverCalls.get(host) ?? 0) + 1);
    const answer = answers.get(host);
    if (!answer) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return typeof answer === "function" ? answer() : answer;
  };
  const connect: EgressUpstreamConnector = (request) => {
    dials.push(request.address);
    const port = simulated.get(request.address) ?? trap.port;
    return directConnector({ ...request, address: "127.0.0.1", family: 4, port });
  };
  const manager = createEgressProxyManager({
    resolver,
    connect,
    isPublicAddress: (address) => simulated.has(address) || isPublicAddress(address),
    sshTool: { kind: "openbsd-nc", path: "/usr/bin/nc" },
    onConnection: (record) => records.push(record),
    limits,
    // Deterministic: the simulated "public" blocks are not on this host unless a test says so.
    networkInterfaces: () => ({}),
    ...extra,
  });
  return { originA, originB, trap, dials, records, answers, resolverCalls, manager };
}

async function destroyFixture(current: Fixture): Promise<void> {
  await current.manager.close();
  await Promise.all([current.originA.close(), current.originB.close(), current.trap.close()]);
}

beforeEach(async () => {
  fixture = await createFixture();
});

afterEach(async () => {
  await Promise.all(extraManagers.map((manager) => manager.close()));
  extraManagers = [];
  await destroyFixture(fixture);
});

function expectNoPrivateDial(current: Fixture = fixture): void {
  expect(current.trap.connections()).toBe(0);
  for (const address of current.dials) expect([PUBLIC_A, PUBLIC_B, PUBLIC_A6, PUBLIC_C]).toContain(address);
}

function ipv6Bytes(address: string): Uint8Array {
  const parsed = parseIpLiteral(address);
  if (!parsed || parsed.family !== 6) throw new Error(`not IPv6: ${address}`);
  return parsed.bytes;
}

function authority(address: string, port: number): string {
  return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
}

describe("public targets through all three protocols", () => {
  test("HTTP CONNECT reaches two unrelated public targets", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-connect" });
    for (const [host, origin] of [["alpha.public.test", "A"], ["beta.public.test", "B"]] as const) {
      const tunnel = await openConnectTunnel(grant.port, `${host}:443`);
      expect(tunnel.response.status).toBe(200);
      const response = await tunnelRequest(tunnel.socket, host, "/through-connect", true);
      expect(response.body).toBe(`origin=${origin} GET /through-connect host=${host} body=`);
      tunnel.socket.destroy();
    }
    expect(fixture.originA.connections()).toBe(1);
    expect(fixture.originB.connections()).toBe(1);
    expectNoPrivateDial();
  });

  test("plain HTTP proxy forwards absolute-URI GET and POST to two unrelated public targets", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-http" });
    const get = await proxyExchange(grant.port, "GET http://alpha.public.test/items?page=2 HTTP/1.1\r\nHost: alpha.public.test\r\nProxy-Connection: keep-alive\r\n\r\n");
    expect(get.status).toBe(200);
    expect(get.body).toBe("origin=A GET /items?page=2 host=alpha.public.test body=");
    expect(get.headers.connection).toBe("close");
    expect(get.headers["keep-alive"]).toBeUndefined();
    const post = await proxyExchange(grant.port, "POST http://beta.public.test:8080/submit HTTP/1.1\r\nHost: wrong.example\r\nContent-Length: 5\r\n\r\nhello");
    expect(post.status).toBe(200);
    expect(post.body).toBe("origin=B POST /submit host=beta.public.test:8080 body=hello");
    const headA = fixture.originA.requests()[0] ?? "";
    expect(headA.split("\r\n")[0]).toBe("GET /items?page=2 HTTP/1.1");
    expect(headA).toContain("\r\nConnection: close");
    expect(headA.toLowerCase()).not.toContain("proxy-connection");
    expectNoPrivateDial();
  });

  test("SOCKS5 CONNECT reaches two unrelated public targets by domain, IPv4 and IPv6", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-socks" });
    const cases = [
      { address: { domain: "alpha.public.test" }, host: "alpha.public.test", origin: "A" },
      { address: { domain: "beta.public.test" }, host: "beta.public.test", origin: "B" },
      { address: { ipv4: PUBLIC_B }, host: PUBLIC_B, origin: "B" },
      { address: { ipv6: ipv6Bytes(PUBLIC_A6) }, host: "v6", origin: "A" },
    ] as const;
    for (const entry of cases) {
      const result = await socks5Connect(grant.port, entry.address, 80);
      expect(result.methodReply).toEqual(Buffer.from([0x05, 0x00]));
      expect(result.reply).toBe(0x00);
      const response = await tunnelRequest(result.socket, entry.host, "/socks", true);
      expect(response.body).toBe(`origin=${entry.origin} GET /socks host=${entry.host} body=`);
      result.socket.destroy();
    }
    expect(fixture.dials).toEqual([PUBLIC_A, PUBLIC_B, PUBLIC_B, PUBLIC_A6]);
    expectNoPrivateDial();
  });

  test("CONNECT to an IPv6 literal and to a mixed answer dials only the public address", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-mixed" });
    const v6 = await openConnectTunnel(grant.port, `[${PUBLIC_A6}]:443`);
    expect(v6.response.status).toBe(200);
    expect((await tunnelRequest(v6.socket, "v6", "/", true)).body).toStartWith("origin=A");
    v6.socket.destroy();
    const mixed = await openConnectTunnel(grant.port, "mixed.public.test:443");
    expect(mixed.response.status).toBe(200);
    expect((await tunnelRequest(mixed.socket, "mixed", "/", true)).body).toStartWith("origin=B");
    mixed.socket.destroy();
    expect(fixture.dials).toEqual([PUBLIC_A6, PUBLIC_B]);
    await waitFor(() => fixture.records.length === 2, 3_000, "records");
    const mixedRecord = fixture.records.find((record) => record.target?.host === "mixed.public.test");
    expect(mixedRecord?.address).toBe(PUBLIC_B);
    expect(mixedRecord?.rejectedAddresses?.map((entry) => entry.range)).toEqual(["private", "loopback"]);
  });
});

describe("non-public destinations are refused without any connection attempt", () => {
  test("domains resolving to loopback, private, link-local, CGNAT, ULA and mapped addresses", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-deny-dns" });
    for (const [index, address] of PRIVATE_TARGETS.entries()) {
      const host = `private-${index}.evil.test`;
      const connect = await openConnectTunnel(grant.port, `${host}:${fixture.trap.port}`);
      expect(connect.response.status, `${address} via CONNECT`).toBe(403);
      expect(connect.response.headers["x-chili-egress-reason"]).toBe("non_public_address");
      connect.socket.destroy();
      const forward = await proxyExchange(grant.port, `GET http://${host}:${fixture.trap.port}/ HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      expect(forward.status, `${address} via HTTP`).toBe(403);
      const socks = await socks5Connect(grant.port, { domain: host }, fixture.trap.port);
      expect(socks.reply, `${address} via SOCKS5`).toBe(0x02);
      socks.socket.destroy();
    }
    expect(fixture.dials).toEqual([]);
    expectNoPrivateDial();
  });

  test("the same addresses as literals in CONNECT, absolute URIs and SOCKS5 IPv4/IPv6 requests", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-deny-literal" });
    for (const address of PRIVATE_TARGETS) {
      const connect = await openConnectTunnel(grant.port, authority(address, fixture.trap.port));
      expect(connect.response.status, `${address} via CONNECT`).toBe(403);
      connect.socket.destroy();
      const forward = await proxyExchange(grant.port, `GET http://${authority(address, fixture.trap.port)}/ HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(forward.status, `${address} via HTTP`).toBe(403);
      const socksAddress = address.includes(":") ? { ipv6: ipv6Bytes(address) } : { ipv4: address };
      const socks = await socks5Connect(grant.port, socksAddress, fixture.trap.port);
      expect(socks.reply, `${address} via SOCKS5`).toBe(0x02);
      socks.socket.destroy();
    }
    expect(fixture.dials).toEqual([]);
    expectNoPrivateDial();
  });

  test("with the production connector and policy, a real loopback listener never sees a connection", async () => {
    const manager = createEgressProxyManager({
      resolver: async () => ["127.0.0.1"],
      sshTool: null,
    });
    extraManagers.push(manager);
    const grant = await manager.openGrant({ leaseId: "lease-real-loopback" });
    const targets = [`127.0.0.1:${fixture.trap.port}`, `localhost:${fixture.trap.port}`, `rebound.test:${fixture.trap.port}`];
    for (const target of targets) {
      expect((await openConnectTunnel(grant.port, target)).response.status, target).toBe(403);
      expect((await proxyExchange(grant.port, `GET http://${target}/ HTTP/1.1\r\nHost: x\r\n\r\n`)).status, target).toBe(403);
    }
    const socks = await socks5Connect(grant.port, { ipv4: "127.0.0.1" }, fixture.trap.port);
    expect(socks.reply).toBe(0x02);
    socks.socket.destroy();
    // The proxy's own port is loopback too: a grant cannot be used to reach another grant.
    expect((await openConnectTunnel(grant.port, `127.0.0.1:${grant.port}`)).response.status).toBe(403);
    expect(fixture.trap.connections()).toBe(0);
  });

  test("the production connector dials the admitted IP when policy allows it", async () => {
    // Treat 127.0.0.1 as "public" only for this manager to exercise directConnector end to end.
    const manager = createEgressProxyManager({
      resolver: async () => ["127.0.0.1"],
      isPublicAddress: (address) => address === "127.0.0.1",
      // lo0 is a local network and would (correctly) refuse 127.0.0.1; hide it for this connector test.
      networkInterfaces: () => ({}),
      sshTool: null,
    });
    extraManagers.push(manager);
    const grant = await manager.openGrant({ leaseId: "lease-direct" });
    const response = await proxyExchange(grant.port, `GET http://alpha.public.test:${fixture.originA.port}/direct HTTP/1.1\r\nHost: x\r\n\r\n`);
    expect(response.body).toBe(`origin=A GET /direct host=alpha.public.test:${fixture.originA.port} body=`);
  });
});

describe("DNS rebinding and redirects", () => {
  test("each connection resolves once and dials what it checked; a rebound answer is refused", async () => {
    let calls = 0;
    fixture.answers.set("rebind.test", () => (++calls === 1 ? [PUBLIC_A] : ["10.0.0.1"]));
    const grant = await fixture.manager.openGrant({ leaseId: "lease-rebind" });
    const first = await openConnectTunnel(grant.port, "rebind.test:80");
    expect(first.response.status).toBe(200);
    // Two requests over the same tunnel: still the first admitted IP, no new lookup.
    expect((await tunnelRequest(first.socket, "rebind.test", "/one")).body).toStartWith("origin=A GET /one");
    expect((await tunnelRequest(first.socket, "rebind.test", "/two", true)).body).toStartWith("origin=A GET /two");
    first.socket.destroy();
    expect(fixture.resolverCalls.get("rebind.test")).toBe(1);
    const second = await openConnectTunnel(grant.port, "rebind.test:80");
    expect(second.response.status).toBe(403);
    second.socket.destroy();
    const socks = await socks5Connect(grant.port, { domain: "rebind.test" }, 80);
    expect(socks.reply).toBe(0x02);
    socks.socket.destroy();
    expect(fixture.resolverCalls.get("rebind.test")).toBe(3);
    expect(fixture.dials).toEqual([PUBLIC_A]);
    expectNoPrivateDial();
  });

  test("the proxy does not follow redirects; the client's next connection is re-admitted", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-redirect" });
    const socket = await connectTcp(grant.port);
    socket.write("GET http://alpha.public.test/redirect HTTP/1.1\r\nHost: alpha.public.test\r\n\r\n");
    const redirect = await readHttpResponse(socket);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBe("http://private.redirect.test/landing");
    expect(redirect.headers.connection).toBe("close");
    await waitForClose(socket);
    const followed = await proxyExchange(grant.port, "GET http://private.redirect.test/landing HTTP/1.1\r\nHost: private.redirect.test\r\n\r\n");
    expect(followed.status).toBe(403);
    expect(fixture.dials).toEqual([PUBLIC_A]);
    expectNoPrivateDial();
  });

  test("a misbehaving origin that keeps the connection alive still cannot be reused for another host", async () => {
    const sticky = await startOrigin("sticky", { ignoreConnectionClose: true });
    const manager = createEgressProxyManager({
      resolver: async () => [PUBLIC_A],
      isPublicAddress: (address) => address === PUBLIC_A,
      connect: (request) => directConnector({ ...request, address: "127.0.0.1", family: 4, port: sticky.port }),
      sshTool: null,
    });
    extraManagers.push(manager);
    try {
      const grant = await manager.openGrant({ leaseId: "lease-sticky" });
      const socket = await connectTcp(grant.port);
      socket.write("GET http://alpha.public.test/ HTTP/1.1\r\nHost: alpha.public.test\r\n\r\n");
      const response = await readHttpResponse(socket);
      expect(response.headers.connection).toBe("close");
      expect(response.headers["keep-alive"]).toBeUndefined();
      // The proxy ends the exchange itself once the framed response is complete.
      await waitForClose(socket);
      await waitFor(() => sticky.sockets().length === 0, 3_000, "upstream closed by the proxy");
    } finally {
      await sticky.close();
    }
  });
});

describe("grant lifecycle", () => {
  test("close() stops the port and disconnects live tunnels", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-close" });
    const tunnel = await openConnectTunnel(grant.port, "alpha.public.test:80");
    expect(tunnel.response.status).toBe(200);
    expect((await tunnelRequest(tunnel.socket, "alpha.public.test", "/live")).status).toBe(200);
    const socks = await socks5Connect(grant.port, { domain: "beta.public.test" }, 80);
    expect(socks.reply).toBe(0x00);
    const idle = await connectTcp(grant.port);
    await waitFor(() => grant.activeConnections() === 3, 3_000, "three connections");
    await grant.close();
    expect(grant.closed).toBe(true);
    await Promise.all([waitForClose(tunnel.socket), waitForClose(socks.socket), waitForClose(idle)]);
    await waitFor(() => fixture.originA.sockets().length === 0, 3_000, "upstream sockets closed");
    expect(await probeConnect(grant.port)).toBe("ECONNREFUSED");
    expect(grant.activeConnections()).toBe(0);
    expect(fixture.manager.grants()).toEqual([]);
    const closeReasons = fixture.records.map((record) => record.closeReason ?? record.reason).sort();
    expect(closeReasons).toEqual(["grant_closed", "grant_closed", "grant_closed"]);
    await grant.close(); // idempotent
  });

  test("freeze() refuses new connections while existing tunnels keep working until close()", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-freeze" });
    const tunnel = await openConnectTunnel(grant.port, "alpha.public.test:80");
    expect(tunnel.response.status).toBe(200);
    // A client connection accepted before the freeze, still without a request.
    const accepted = await connectTcp(grant.port);
    await waitFor(() => grant.activeConnections() === 2, 3_000, "accepted before freeze");
    const dialsBefore = fixture.dials.length;
    grant.freeze();
    const refused = await connectTcp(grant.port);
    await waitForClose(refused);
    // It cannot open a new upstream after the freeze either.
    accepted.write("CONNECT alpha.public.test:80 HTTP/1.1\r\nHost: alpha.public.test:80\r\n\r\n");
    expect((await readHttpResponse(accepted, 3_000, { connect: true })).status).toBe(503);
    expect(fixture.dials.length).toBe(dialsBefore);
    expect((await tunnelRequest(tunnel.socket, "alpha.public.test", "/after-freeze", true)).body).toStartWith("origin=A GET /after-freeze");
    await grant.close();
    await waitForClose(tunnel.socket);
    expect(await probeConnect(grant.port)).toBe("ECONNREFUSED");
  });

  test("a grant's port is published to the cross-process registry while it listens", async () => {
    const registered: number[] = [];
    const released: number[] = [];
    const current = await createFixture({}, { registerPort: (port) => {
      registered.push(port);
      return () => { released.push(port); };
    } });
    try {
      const grant = await current.manager.openGrant({ leaseId: "lease-registry" });
      expect(registered).toEqual([grant.port]);
      expect(released).toEqual([]);
      await grant.close();
      expect(released).toEqual([grant.port]);
    } finally { await destroyFixture(current); }
  });

  test("two grants have independent ports; closing one leaves the other working", async () => {
    const first = await fixture.manager.openGrant({ leaseId: "lease-one" });
    const second = await fixture.manager.openGrant({ leaseId: "lease-two" });
    expect(first.port).not.toBe(second.port);
    expect(first.env.HTTPS_PROXY).toBe(`http://127.0.0.1:${first.port}`);
    expect(second.env.HTTPS_PROXY).toBe(`http://127.0.0.1:${second.port}`);
    const tunnelOne = await openConnectTunnel(first.port, "alpha.public.test:80");
    const tunnelTwo = await openConnectTunnel(second.port, "beta.public.test:80");
    expect([tunnelOne.response.status, tunnelTwo.response.status]).toEqual([200, 200]);
    await first.close();
    await waitForClose(tunnelOne.socket);
    expect(await probeConnect(first.port)).toBe("ECONNREFUSED");
    expect((await tunnelRequest(tunnelTwo.socket, "beta.public.test", "/still-open", true)).body).toStartWith("origin=B GET /still-open");
    expect((await proxyExchange(second.port, "GET http://alpha.public.test/new HTTP/1.1\r\nHost: a\r\n\r\n")).body).toStartWith("origin=A GET /new");
    expect(fixture.manager.grants().map((grant) => grant.leaseId)).toEqual(["lease-two"]);
    await waitFor(() => fixture.records.length >= 2, 3_000, "records");
    expect(new Set(fixture.records.map((record) => record.leaseId))).toEqual(new Set(["lease-one", "lease-two"]));
  });

  test("manager close() closes all grants; duplicate leases and opens after close are rejected", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-dup" });
    await expect(fixture.manager.openGrant({ leaseId: "lease-dup" })).rejects.toBeInstanceOf(EgressProxyError);
    await expect(fixture.manager.openGrant({ leaseId: " " })).rejects.toBeInstanceOf(EgressProxyError);
    const other = await fixture.manager.openGrant({ leaseId: "lease-other" });
    const tunnel = await openConnectTunnel(other.port, "alpha.public.test:80");
    await fixture.manager.close();
    await waitForClose(tunnel.socket);
    expect(await probeConnect(grant.port)).toBe("ECONNREFUSED");
    expect(await probeConnect(other.port)).toBe("ECONNREFUSED");
    await expect(fixture.manager.openGrant({ leaseId: "lease-late" })).rejects.toBeInstanceOf(EgressProxyError);
  });

  test("a lease can be reopened after its grant closed", async () => {
    const first = await fixture.manager.openGrant({ leaseId: "lease-again" });
    await first.close();
    const second = await fixture.manager.openGrant({ leaseId: "lease-again" });
    expect((await proxyExchange(second.port, "GET http://alpha.public.test/ HTTP/1.1\r\nHost: a\r\n\r\n")).status).toBe(200);
  });
});

describe("resource limits", () => {
  test("connections over the per-grant limit are closed on accept and never dial", async () => {
    await destroyFixture(fixture);
    fixture = await createFixture({ maxConnectionsPerGrant: 2 });
    const grant = await fixture.manager.openGrant({ leaseId: "lease-limit" });
    const held = await openConnectTunnel(grant.port, "alpha.public.test:80");
    const idle = await connectTcp(grant.port);
    await waitFor(() => grant.activeConnections() === 2, 3_000, "two connections");
    const extra = await connectTcp(grant.port);
    extra.write("CONNECT beta.public.test:80 HTTP/1.1\r\n\r\n");
    await waitForClose(extra);
    expect(fixture.dials).toEqual([PUBLIC_A]);
    expect(fixture.records.some((record) => record.reason === "connection_limit" && record.decision === "denied")).toBe(true);
    idle.destroy();
    await waitFor(() => grant.activeConnections() === 1, 3_000, "slot released");
    const next = await openConnectTunnel(grant.port, "beta.public.test:80");
    expect(next.response.status).toBe(200);
    held.socket.destroy();
    next.socket.destroy();
  });

  test("a refused connection frees its slot as soon as the client hangs up", async () => {
    await destroyFixture(fixture);
    fixture = await createFixture({ maxConnectionsPerGrant: 1 });
    const grant = await fixture.manager.openGrant({ leaseId: "lease-prompt-release" });
    const started = Date.now();
    for (let index = 0; index < 5; index += 1) {
      // Each refusal must be fully released before the next connection, or the limit of 1 would reject it.
      const refused = await openConnectTunnel(grant.port, `private-0.evil.test:80`);
      expect(refused.response.status).toBe(403);
      refused.socket.destroy();
      await waitFor(() => grant.activeConnections() === 0, 500, "slot released");
    }
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fixture.records.map((record) => record.reason)).toEqual(Array(5).fill("non_public_address"));
  });

  test("handshake timeout closes silent and slow clients", async () => {
    await destroyFixture(fixture);
    fixture = await createFixture({ handshakeTimeoutMs: 150 });
    const grant = await fixture.manager.openGrant({ leaseId: "lease-handshake" });
    const silent = await connectTcp(grant.port);
    const started = Date.now();
    await waitForClose(silent);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    const slow = await connectTcp(grant.port);
    slow.write("GET http://alpha.public.test/ HTTP/1.1\r\nHost: a\r\n");
    const response = await readHttpResponse(slow);
    expect(response.status).toBe(408);
    const slowSocks = await connectTcp(grant.port);
    slowSocks.write(Buffer.from([0x05]));
    await waitForClose(slowSocks);
    await waitFor(() => fixture.records.length === 3, 3_000, "records");
    expect(fixture.records.map((record) => [record.decision, record.reason])).toEqual([
      ["failed", "handshake_timeout"],
      ["failed", "handshake_timeout"],
      ["failed", "handshake_timeout"],
    ]);
    expect(fixture.dials).toEqual([]);
  });

  test("idle tunnels are closed; traffic keeps them alive", async () => {
    await destroyFixture(fixture);
    fixture = await createFixture({ idleTimeoutMs: 250 });
    const grant = await fixture.manager.openGrant({ leaseId: "lease-idle" });
    const tunnel = await openConnectTunnel(grant.port, "alpha.public.test:80");
    for (let index = 0; index < 5; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await tunnelRequest(tunnel.socket, "alpha.public.test", `/tick-${index}`)).status).toBe(200);
    }
    const quietSince = Date.now();
    await waitForClose(tunnel.socket, 3_000);
    expect(Date.now() - quietSince).toBeGreaterThanOrEqual(200);
    await waitFor(() => fixture.records.length === 1, 3_000, "record");
    expect(fixture.records[0]).toMatchObject({ decision: "allowed", closeReason: "idle_timeout" });
  });

  test("oversized request heads get 431; slow DNS and refused upstreams map to protocol errors", async () => {
    await destroyFixture(fixture);
    fixture = await createFixture({ maxHeaderBytes: 1_024, dnsTimeoutMs: 100 });
    fixture.answers.set("hang.test", () => {
      throw new Error("unused");
    });
    const grant = await fixture.manager.openGrant({ leaseId: "lease-errors" });
    const huge = await proxyExchange(grant.port, `GET http://alpha.public.test/ HTTP/1.1\r\nX-Pad: ${"x".repeat(2_000)}\r\n\r\n`);
    expect(huge.status).toBe(431);
    const missing = await openConnectTunnel(grant.port, "missing.test:443");
    expect(missing.response.status).toBe(502);
    expect(missing.response.headers["x-chili-egress-reason"]).toBe("dns_failed");
    missing.socket.destroy();
    const missingSocks = await socks5Connect(grant.port, { domain: "missing.test" }, 443);
    expect(missingSocks.reply).toBe(0x04);
    missingSocks.socket.destroy();
    expect(fixture.dials).toEqual([]);
  });

  test("slow resolver hits the DNS timeout", async () => {
    const manager = createEgressProxyManager({
      resolver: () => new Promise(() => {}),
      limits: { dnsTimeoutMs: 80 },
      sshTool: null,
    });
    extraManagers.push(manager);
    const grant = await manager.openGrant({ leaseId: "lease-dns-timeout" });
    const response = await openConnectTunnel(grant.port, "slow.test:443");
    expect(response.response.status).toBe(504);
    expect(response.response.headers["x-chili-egress-reason"]).toBe("dns_timeout");
    response.socket.destroy();
  });

  test("a refused upstream answers 502 / SOCKS 0x05", async () => {
    const closed = await startTrap();
    const port = closed.port;
    await closed.close();
    const manager = createEgressProxyManager({
      resolver: async () => [PUBLIC_A],
      isPublicAddress: (address) => address === PUBLIC_A,
      connect: (request) => directConnector({ ...request, address: "127.0.0.1", family: 4, port }),
      sshTool: null,
    });
    extraManagers.push(manager);
    const grant = await manager.openGrant({ leaseId: "lease-refused" });
    const tunnel = await openConnectTunnel(grant.port, "alpha.public.test:443");
    expect(tunnel.response.status).toBe(502);
    expect(tunnel.response.headers["x-chili-egress-reason"]).toBe("connect_refused");
    tunnel.socket.destroy();
    const socks = await socks5Connect(grant.port, { domain: "alpha.public.test" }, 443);
    expect(socks.reply).toBe(0x05);
    socks.socket.destroy();
  });
});

describe("protocol edges", () => {
  test("SOCKS5 BIND and UDP ASSOCIATE get 'command not supported'; unknown ATYP and auth-only greetings are refused", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-socks-edges" });
    const bind = await socks5Connect(grant.port, { domain: "alpha.public.test" }, 80, { command: 0x02 });
    expect(bind.reply).toBe(0x07);
    const udp = await socks5Connect(grant.port, { ipv4: PUBLIC_A }, 80, { command: 0x03 });
    expect(udp.reply).toBe(0x07);
    const atyp = await socks5Connect(grant.port, { raw: Buffer.from([0x05, 1, 2, 3, 4]) }, 80);
    expect(atyp.reply).toBe(0x08);
    const auth = await socks5Connect(grant.port, { domain: "alpha.public.test" }, 80, { methods: [0x02] });
    expect(auth.methodReply).toEqual(Buffer.from([0x05, 0xff]));
    await Promise.all([bind, udp, atyp, auth].map((result) => waitForClose(result.socket)));
    const socks4 = await connectTcp(grant.port);
    socks4.write(Buffer.from([0x04, 0x01, 0x00, 0x50, 198, 51, 100, 10, 0x00]));
    const reply = await new Promise<Buffer>((resolve) => socks4.once("data", resolve));
    expect(reply[1]).toBe(0x5b);
    expect(fixture.dials).toEqual([]);
  });

  test("malformed and non-proxy HTTP requests are rejected", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-http-edges" });
    const cases: Array<readonly [string, number]> = [
      ["GET / HTTP/1.1\r\nHost: alpha.public.test\r\n\r\n", 400],
      ["GET https://alpha.public.test/ HTTP/1.1\r\n\r\n", 400],
      ["CONNECT alpha.public.test HTTP/1.1\r\n\r\n", 400],
      ["CONNECT alpha.public.test:0 HTTP/1.1\r\n\r\n", 400],
      ["GET http://alpha.public.test/ HTTP/2.0\r\n\r\n", 505],
      ["GET http://alpha.public.test/ HTTP/1.1\r\n folded: header\r\n\r\n", 400],
      ["GET http://exa mple/ HTTP/1.1\r\n\r\n", 400],
    ];
    for (const [raw, status] of cases) expect((await proxyExchange(grant.port, raw)).status, JSON.stringify(raw)).toBe(status);
    expect(fixture.dials).toEqual([]);
  });

  test("CONNECT payload sent before the 200 reaches the origin", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-early-data" });
    const socket = await connectTcp(grant.port);
    socket.write("CONNECT alpha.public.test:80 HTTP/1.1\r\n\r\nGET /early HTTP/1.1\r\nHost: early\r\nConnection: close\r\n\r\n");
    const established = await readHttpResponse(socket, 3_000, { connect: true });
    expect(established.status).toBe(200);
    const body = established.leftover.length ? established.leftover.toString("latin1") : "";
    const response = body.includes("origin=A") ? body : (await readHttpResponse(socket)).body;
    expect(response).toContain("origin=A GET /early host=early");
    socket.destroy();
  });
});

describe("throughput", () => {
  test("multi-megabyte transfers in both directions arrive intact and are counted", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-bulk" });
    const size = 4 * 1024 * 1024;
    const tunnel = await openConnectTunnel(grant.port, "alpha.public.test:80");
    const download = await tunnelRequest(tunnel.socket, "alpha.public.test", `/bulk?bytes=${size}`);
    expect(download.body.length).toBe(size);
    expect(download.body).toBe("a".repeat(size));
    const upload = Buffer.alloc(2 * 1024 * 1024, 0x62);
    tunnel.socket.write(`POST /upload-size HTTP/1.1\r\nHost: alpha.public.test\r\nContent-Length: ${upload.length}\r\nConnection: close\r\n\r\n`);
    tunnel.socket.write(upload);
    expect((await readHttpResponse(tunnel.socket, 10_000)).body).toBe(`received=${upload.length}`);
    tunnel.socket.destroy();
    await waitFor(() => fixture.records.length === 1, 3_000, "record");
    expect(fixture.records[0]!.bytesFromUpstream).toBeGreaterThan(size);
    expect(fixture.records[0]!.bytesToUpstream).toBeGreaterThan(upload.length);
  });
});

describe("diagnostics", () => {
  test("records carry lease, target, decision and byte counts but never credentials, paths or bodies", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-log" });
    const secret = "sekrit-token-4f1c";
    const forward = await proxyExchange(grant.port, [
      `POST http://user:${secret}-userinfo@alpha.public.test/upload?access_token=${secret}-query HTTP/1.1`,
      "Host: alpha.public.test",
      `Authorization: Bearer ${secret}-auth`,
      `Cookie: session=${secret}-cookie`,
      `Proxy-Authorization: Basic ${secret}-proxy`,
      "Content-Length: 21",
      "",
      `body-${secret}`,
    ].join("\r\n"));
    expect(forward.status).toBe(200);
    const tunnel = await openConnectTunnel(grant.port, "beta.public.test:443", `Proxy-Authorization: Basic ${secret}-connect\r\n`);
    await tunnelRequest(tunnel.socket, "beta.public.test", "/", true);
    tunnel.socket.destroy();
    const denied = await proxyExchange(grant.port, `GET http://private-1.evil.test/?k=${secret}-denied HTTP/1.1\r\nCookie: ${secret}-denied-cookie\r\n\r\n`);
    expect(denied.status).toBe(403);
    await waitFor(() => fixture.records.length === 3, 3_000, "records");

    // The origin got the end-to-end credentials, never the proxy credentials or the userinfo.
    const originHead = fixture.originA.requests()[0] ?? "";
    expect(originHead).toContain(`Authorization: Bearer ${secret}-auth`);
    expect(originHead).toContain(`Cookie: session=${secret}-cookie`);
    expect(originHead).not.toContain("Proxy-Authorization");
    expect(originHead).not.toContain(`${secret}-userinfo`);

    const serialized = JSON.stringify([fixture.records, grant.recentConnections()]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("/upload");
    const [post, connect, deny] = fixture.records;
    expect(post).toMatchObject({ leaseId: "lease-log", protocol: "http-forward", target: { host: "alpha.public.test", port: 80 }, address: PUBLIC_A, decision: "allowed" });
    expect(post!.bytesToUpstream).toBeGreaterThan(21);
    expect(post!.bytesFromUpstream).toBeGreaterThan(0);
    expect(connect).toMatchObject({ protocol: "http-connect", target: { host: "beta.public.test", port: 443 }, address: PUBLIC_B, decision: "allowed" });
    expect(deny).toMatchObject({ protocol: "http-forward", decision: "denied", reason: "non_public_address", bytesToUpstream: 0, bytesFromUpstream: 0 });
    expect(deny!.rejectedAddresses).toEqual([{ address: "10.1.2.3", range: "private" }]);
    expect(grant.recentConnections()).toHaveLength(3);
  });

  test("hostile SOCKS5 domain bytes never reach the record verbatim", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-log-injection" });
    const socks = await socks5Connect(grant.port, { domain: "evil\r\nFAKE LOG LINE\u0000.test" }, 80);
    expect(socks.reply).toBe(0x04);
    socks.socket.destroy();
    await waitFor(() => fixture.records.length === 1, 3_000, "record");
    expect(fixture.records[0]).toMatchObject({ protocol: "socks5", decision: "denied", reason: "invalid_target" });
    expect(fixture.records[0]!.target?.host).toBe("evil??FAKE?LOG?LINE?.test");
  });

  test("the grant reports its env, SSH route and summary", async () => {
    const grant = await fixture.manager.openGrant({ leaseId: "lease-env", noProxy: ["localhost:3000"] });
    expect(grant.host).toBe("127.0.0.1");
    expect(grant.env.ALL_PROXY).toBe(`socks5h://127.0.0.1:${grant.port}`);
    expect(grant.env.NO_PROXY).toBe("localhost:3000");
    expect(grant.env.GIT_SSH_COMMAND).toBe(`ssh -o 'ProxyCommand=/usr/bin/nc -X 5 -x 127.0.0.1:${grant.port} %h %p'`);
    expect(grant.ssh.status).toBe("proxied");
    expect(grant.grants[0]?.kind).toBe("internet");
  });
});

describe("the egress port pool", () => {
  test("proxies listen only inside the pool, and a full pool refuses with a clear error (4th review §2)", async () => {
    const { createServer } = await import("node:net");
    // Two adjacent free ports form a tiny pool; the manager fills it, then refuses.
    const probe = createServer();
    const start = await new Promise<number>((resolve) => probe.listen(0, "127.0.0.1", () => resolve((probe.address() as { port: number }).port)));
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const manager = createEgressProxyManager({ resolver: async () => [], sshTool: null, portPool: { start, size: 1 } });
    try {
      const grant = await manager.openGrant({ leaseId: "lease-pool-1" });
      expect(grant.port).toBe(start);
      const refused = await manager.openGrant({ leaseId: "lease-pool-2" }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(EgressProxyError);
      expect((refused as Error).message).toContain(`could not allocate a proxy port in the egress pool ${start}-${start}`);
      // The port comes back to the pool when its lease closes.
      await grant.close();
      expect((await manager.openGrant({ leaseId: "lease-pool-3" })).port).toBe(start);
    } finally { await manager.close(); }
    // A pool port another process holds is skipped, never shared.
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(start, "127.0.0.1", () => resolve()));
    const blocked = createEgressProxyManager({ resolver: async () => [], sshTool: null, portPool: { start, size: 1 } });
    try {
      await expect(blocked.openGrant({ leaseId: "lease-pool-4" })).rejects.toThrow("could not allocate a proxy port in the egress pool");
    } finally { await blocked.close(); holder.close(); }
  });

  test("a severed lease drops its connections and refuses new ones but keeps its port until it closes", async () => {
    const { createServer, connect } = await import("node:net");
    const probe = createServer();
    const start = await new Promise<number>((resolve) => probe.listen(0, "127.0.0.1", () => resolve((probe.address() as { port: number }).port)));
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const manager = createEgressProxyManager({ resolver: async () => [], sshTool: null, portPool: { start, size: 1 } });
    try {
      const grant = await manager.openGrant({ leaseId: "lease-sever" });
      const socket = connect(grant.port, "127.0.0.1");
      await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      for (let attempt = 0; attempt < 50 && grant.activeConnections() === 0; attempt++) await Bun.sleep(10);
      expect(grant.activeConnections()).toBe(1);
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      grant.sever();
      await closed;
      expect(grant.activeConnections()).toBe(0);
      // Still bound: no other lease can take the port while the old tree may run.
      expect(grant.closed).toBe(false);
      await expect(manager.openGrant({ leaseId: "lease-other" })).rejects.toThrow("could not allocate");
    } finally { await manager.close(); }
  });
});
