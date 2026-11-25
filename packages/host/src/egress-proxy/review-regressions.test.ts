import { afterEach, describe, expect, test } from "bun:test";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { isPublicAddress } from "./address-policy.js";
import type { EgressResolver } from "./admission.js";
import type { EgressConnectionRecord } from "./connection.js";
import { directConnector, type EgressUpstreamConnector } from "./connector.js";
import type { NetworkInterfaceTable } from "./local-networks.js";
import { createEgressProxyManager, EgressProxyError, type EgressProxyManager, type EgressProxyManagerOptions } from "./manager.js";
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
  waitFor,
  waitForClose,
  type OriginServer,
  type TrapServer,
} from "./test-harness.js";

/** Regression tests for the independent security review of the egress proxy (items 1-8). */

const PUBLIC_A = "198.51.100.10";
const PUBLIC_B = "198.51.100.20";
const PUBLIC_A6 = "2001:db8::10";
const PUBLIC_C = "203.0.113.30";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Env {
  manager: EgressProxyManager;
  originA: OriginServer;
  originB: OriginServer;
  trap: TrapServer;
  dials: string[];
  records: EgressConnectionRecord[];
}

/** A manager whose simulated public addresses map to local origins and everything else to a trap. */
async function setup(options: Partial<EgressProxyManagerOptions> = {}, answers: Record<string, string[]> = {}): Promise<Env> {
  const originA = await startOrigin("A");
  const originB = await startOrigin("B");
  const trap = await startTrap();
  const simulated = new Map([[PUBLIC_A, originA.port], [PUBLIC_B, originB.port], [PUBLIC_A6, originA.port], [PUBLIC_C, originB.port]]);
  const table: Record<string, string[]> = {
    "alpha.public.test": [PUBLIC_A],
    "beta.public.test": [PUBLIC_B],
    "v6.public.test": [PUBLIC_A6],
    "gamma.public.test": [PUBLIC_C],
    ...answers,
  };
  const dials: string[] = [];
  const records: EgressConnectionRecord[] = [];
  const connect: EgressUpstreamConnector = (request) => {
    dials.push(request.address);
    return directConnector({ ...request, address: "127.0.0.1", family: 4, port: simulated.get(request.address) ?? trap.port });
  };
  const resolver: EgressResolver = async (host) => {
    const answer = table[host];
    if (!answer) throw new Error(`ENOTFOUND ${host}`);
    return answer;
  };
  const manager = createEgressProxyManager({
    resolver,
    connect,
    isPublicAddress: (address) => simulated.has(address) || isPublicAddress(address),
    sshTool: null,
    networkInterfaces: () => ({}),
    onConnection: (record) => records.push(record),
    ...options,
  });
  cleanups.push(async () => {
    await manager.close();
    await Promise.all([originA.close(), originB.close(), trap.close()]);
  });
  return { manager, originA, originB, trap, dials, records };
}

function iface(address: string, prefix: number): NetworkInterfaceInfo {
  const v6 = address.includes(":");
  const base = { address, netmask: "", mac: "00:00:00:00:00:00", internal: false, cidr: `${address}/${prefix}` };
  return v6 ? { ...base, family: "IPv6", scopeid: 0 } : { ...base, family: "IPv4" };
}

describe("1. the host's own addresses and on-link subnets are not public", () => {
  test("public-looking destinations inside the host's networks are refused over every protocol", async () => {
    // The host holds 198.51.100.77/24 (a "public" IPv4) and 2001:db8::77/64 (a GUA).
    const local: NetworkInterfaceTable = { en0: [iface("198.51.100.77", 24), iface("2001:db8::77", 64)] };
    const env = await setup({ networkInterfaces: () => local });
    const grant = await env.manager.openGrant({ leaseId: "lease-local" });
    for (const target of ["alpha.public.test:80", `${PUBLIC_B}:80`, "198.51.100.77:80", `[${PUBLIC_A6}]:80`, "v6.public.test:80"]) {
      const tunnel = await openConnectTunnel(grant.port, target);
      expect(tunnel.response.status, target).toBe(403);
      tunnel.socket.destroy();
    }
    expect((await proxyExchange(grant.port, "GET http://alpha.public.test/ HTTP/1.1\r\nHost: a\r\n\r\n")).status).toBe(403);
    const socks = await socks5Connect(grant.port, { domain: "beta.public.test" }, 80);
    expect(socks.reply).toBe(0x02);
    socks.socket.destroy();
    // A public address outside those networks still works.
    const outside = await openConnectTunnel(grant.port, "gamma.public.test:80");
    expect(outside.response.status).toBe(200);
    outside.socket.destroy();
    expect(env.dials).toEqual([PUBLIC_C]);
    expect(env.trap.connections()).toBe(0);
    await waitFor(() => env.records.length >= 8, 3_000, "records");
    expect(env.records.find((record) => record.target?.host === "alpha.public.test")?.rejectedAddresses)
      .toEqual([{ address: PUBLIC_A, range: "local-network" }]);
  });

  test("interfaces are read again right before the dial", async () => {
    let reads = 0;
    const local: NetworkInterfaceTable = { en0: [iface("198.51.100.1", 24)] };
    // First read (admission) sees nothing; the next (dial re-check) sees the new address.
    const env = await setup({ networkInterfaces: () => (reads++ === 0 ? {} : local), localNetworkCacheMs: 0 });
    const grant = await env.manager.openGrant({ leaseId: "lease-iface-change" });
    const tunnel = await openConnectTunnel(grant.port, "alpha.public.test:80");
    expect(tunnel.response.status).toBe(403);
    tunnel.socket.destroy();
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(env.dials).toEqual([]);
  });

  test("every address on this machine's real interfaces is refused even when the policy calls everything public", async () => {
    const env = await setup({ isPublicAddress: () => true, networkInterfaces: networkInterfaces });
    const grant = await env.manager.openGrant({ leaseId: "lease-real-ifaces" });
    const addresses = [...new Set(Object.values(networkInterfaces()).flatMap((entries) => entries ?? []).map((info) => info.address))];
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) {
      const tunnel = await openConnectTunnel(grant.port, address.includes(":") ? `[${address}]:80` : `${address}:80`);
      expect(tunnel.response.status, address).toBe(403);
      tunnel.socket.destroy();
    }
    expect(env.dials).toEqual([]);
    expect(env.trap.connections()).toBe(0);
  });
});

describe("2. proxy ports cannot be borrowed as loopback grants", () => {
  test("reservedPorts / isHostOwnedPort track every listening proxy port", async () => {
    const env = await setup();
    const first = await env.manager.openGrant({ leaseId: "lease-p1" });
    const second = await env.manager.openGrant({ leaseId: "lease-p2", mode: "lan", targets: [{ address: "10.0.0.5", port: 80 }] });
    expect(env.manager.reservedPorts()).toEqual(new Set([first.port, second.port]));
    expect(env.manager.isHostOwnedPort(first.port)).toBe(true);
    expect(env.manager.isHostOwnedPort(first.port + 1 === second.port ? first.port + 2 : first.port + 1)).toBe(false);
    await first.close();
    expect(env.manager.reservedPorts()).toEqual(new Set([second.port]));
    expect(env.manager.isHostOwnedPort(first.port)).toBe(false);
  });

  test("a port that is an active loopback grant is never used for a proxy", async () => {
    let manager: EgressProxyManager | undefined;
    const avoided: number[] = [];
    const env = await setup({
      avoidPorts: () => {
        // Pretend the first port the proxy got is somebody's loopback grant.
        if (avoided.length === 0) avoided.push(...manager!.reservedPorts());
        return avoided;
      },
    });
    manager = env.manager;
    const grant = await env.manager.openGrant({ leaseId: "lease-avoid" });
    expect(avoided).toHaveLength(1);
    expect(grant.port).not.toBe(avoided[0]);
    expect(env.manager.reservedPorts()).toEqual(new Set([grant.port]));
    expect(await probeConnect(avoided[0]!)).toBe("ECONNREFUSED");
  });

  test("when every port conflicts, opening fails and nothing stays listening", async () => {
    let manager: EgressProxyManager | undefined;
    const seen = new Set<number>();
    const env = await setup({
      avoidPorts: () => {
        for (const port of manager!.reservedPorts()) seen.add(port);
        return seen;
      },
    });
    manager = env.manager;
    await expect(env.manager.openGrant({ leaseId: "lease-no-port" })).rejects.toBeInstanceOf(EgressProxyError);
    expect(env.manager.reservedPorts().size).toBe(0);
    expect(env.manager.grants()).toEqual([]);
    for (const port of seen) expect(await probeConnect(port)).toBe("ECONNREFUSED");
  });
});

describe("4. one request per forward connection", () => {
  test("pipelined requests after the first never reach any origin", async () => {
    const env = await setup();
    const grant = await env.manager.openGrant({ leaseId: "lease-pipeline" });
    const socket = await connectTcp(grant.port);
    socket.write([
      "GET http://alpha.public.test/one HTTP/1.1\r\nHost: a\r\n\r\n",
      "GET http://beta.public.test/two HTTP/1.1\r\nHost: b\r\n\r\n",
      "GET http://alpha.public.test/three HTTP/1.1\r\nHost: a\r\n\r\n",
    ].join(""));
    const response = await readHttpResponse(socket);
    expect(response.body).toBe("origin=A GET /one host=alpha.public.test body=");
    await waitForClose(socket);
    expect(env.originA.requests()).toHaveLength(1);
    expect(env.originB.connections()).toBe(0);
    expect(env.dials).toEqual([PUBLIC_A]);
  });

  test("a keep-alive origin gets exactly the framed request (Content-Length) and the proxy closes after the response", async () => {
    const recorder = await startRecorder((raw) => raw.includes("hello"), "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok");
    cleanups.push(() => recorder.close());
    const env = await setup({ connect: (request) => directConnector({ ...request, address: "127.0.0.1", family: 4, port: recorder.port }) });
    const grant = await env.manager.openGrant({ leaseId: "lease-cl" });
    const socket = await connectTcp(grant.port);
    socket.write("POST http://alpha.public.test/up HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nConnection: content-length, transfer-encoding, host\r\n\r\nhelloGET http://beta.public.test/smuggled HTTP/1.1\r\n\r\n");
    const response = await readHttpResponse(socket);
    expect(response.body).toBe("ok");
    expect(response.headers.connection).toBe("close");
    await waitForClose(socket);
    await recorder.allClosed();
    const [raw] = recorder.received();
    expect(raw).toStartWith("POST /up HTTP/1.1\r\n");
    expect(raw).toContain("\r\nContent-Length: 5\r\n");
    expect(raw).toEndWith("\r\n\r\nhello");
    expect(raw).not.toContain("smuggled");
    await waitFor(() => env.records.length === 1, 3_000, "record");
    expect(env.records[0]?.closeReason).toBe("response_complete");
  });

  test("a chunked request body is forwarded to its terminal chunk and nothing after", async () => {
    const recorder = await startRecorder((raw) => raw.endsWith("X-Trailer: t\r\n\r\n"), "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    cleanups.push(() => recorder.close());
    const env = await setup({ connect: (request) => directConnector({ ...request, address: "127.0.0.1", family: 4, port: recorder.port }) });
    const grant = await env.manager.openGrant({ leaseId: "lease-chunked" });
    const socket = await connectTcp(grant.port);
    socket.write("POST http://alpha.public.test/c HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\n");
    await new Promise((resolve) => setTimeout(resolve, 30));
    socket.write("6\r\n world\r\n0\r\nX-Trailer: t\r\n\r\nGET http://beta.public.test/smuggled HTTP/1.1\r\n\r\n");
    expect((await readHttpResponse(socket)).body).toBe("ok");
    await waitForClose(socket);
    await recorder.allClosed();
    const [raw] = recorder.received();
    expect(raw).toEndWith("\r\n\r\n5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nX-Trailer: t\r\n\r\n");
    expect(raw).not.toContain("smuggled");
  });

  test("malformed chunked framing ends the connection", async () => {
    const recorder = await startRecorder(() => false, "");
    cleanups.push(() => recorder.close());
    const env = await setup({ connect: (request) => directConnector({ ...request, address: "127.0.0.1", family: 4, port: recorder.port }) });
    const grant = await env.manager.openGrant({ leaseId: "lease-bad-chunk" });
    const socket = await connectTcp(grant.port);
    socket.write("POST http://alpha.public.test/c HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nhello\r\n");
    await waitForClose(socket);
    await waitFor(() => env.records.length === 1, 3_000, "record");
    expect(env.records[0]?.closeReason).toBe("protocol_error");
  });

  test("ambiguous framing is refused before any dial", async () => {
    const env = await setup();
    const grant = await env.manager.openGrant({ leaseId: "lease-ambiguous" });
    const cases = [
      "POST http://alpha.public.test/ HTTP/1.1\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n",
      "POST http://alpha.public.test/ HTTP/1.1\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\nhello",
      "POST http://alpha.public.test/ HTTP/1.1\r\nContent-Length: 5, 5\r\n\r\nhello",
      "POST http://alpha.public.test/ HTTP/1.1\r\nTransfer-Encoding: gzip, chunked\r\n\r\n",
      "POST http://alpha.public.test/ HTTP/1.1\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n",
      "POST http://alpha.public.test/ HTTP/1.1\r\nContent-Length: -1\r\n\r\n",
    ];
    for (const raw of cases) expect((await proxyExchange(grant.port, raw)).status, JSON.stringify(raw)).toBe(400);
    expect(env.dials).toEqual([]);
  });

  test("chunked and HEAD responses from a keep-alive origin end the connection when complete", async () => {
    const chunked = await startRecorder((raw) => raw.includes("\r\n\r\n"), "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\nEXTRA-NOT-RELAYED");
    const head = await startRecorder((raw) => raw.includes("\r\n\r\n"), "HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n");
    cleanups.push(() => chunked.close(), () => head.close());
    for (const [origin, method] of [[chunked, "GET"], [head, "HEAD"]] as const) {
      const env = await setup({ connect: (request) => directConnector({ ...request, address: "127.0.0.1", family: 4, port: origin.port }) });
      const grant = await env.manager.openGrant({ leaseId: `lease-${method}` });
      const socket = await connectTcp(grant.port);
      let raw = "";
      socket.on("data", (data: Buffer) => {
        raw += data.toString("latin1");
      });
      socket.write(`${method} http://alpha.public.test/ HTTP/1.1\r\nHost: a\r\n\r\n`);
      await waitForClose(socket);
      expect(raw).toContain("Connection: close");
      if (method === "GET") {
        expect(raw).toEndWith("3\r\nabc\r\n0\r\n\r\n");
        expect(raw).not.toContain("EXTRA");
      } else {
        expect(raw).toEndWith("\r\n\r\n");
      }
      await origin.allClosed();
    }
  });
});

describe("5. DNS lookups are bounded across the manager", () => {
  test("lookups that outlive their timeout keep their slot; new connections fail fast until they end", async () => {
    const hung: Array<() => void> = [];
    const origin = await startOrigin("A");
    cleanups.push(() => origin.close());
    const resolver: EgressResolver = (host) => host.startsWith("hang")
      ? new Promise((resolve) => hung.push(() => resolve([PUBLIC_A])))
      : Promise.resolve([PUBLIC_A]);
    const manager = createEgressProxyManager({
      resolver,
      isPublicAddress: (address) => address === PUBLIC_A,
      connect: (request) => directConnector({ ...request, address: "127.0.0.1", family: 4, port: origin.port }),
      networkInterfaces: () => ({}),
      sshTool: null,
      limits: { maxConcurrentDnsLookups: 2, dnsTimeoutMs: 50 },
    });
    cleanups.push(() => manager.close());
    const one = await manager.openGrant({ leaseId: "lease-dns-1" });
    const two = await manager.openGrant({ leaseId: "lease-dns-2" });
    const timedOut = await Promise.all([openConnectTunnel(one.port, "hang-1.test:80"), openConnectTunnel(two.port, "hang-2.test:80")]);
    expect(timedOut.map((tunnel) => tunnel.response.status)).toEqual([504, 504]);
    // The limit is global: the other grant is refused too, and fast.
    const started = Date.now();
    const busy = await openConnectTunnel(two.port, "alpha.public.test:80");
    expect(busy.response.status).toBe(503);
    expect(busy.response.headers["x-chili-egress-reason"]).toBe("dns_overloaded");
    expect(Date.now() - started).toBeLessThan(40);
    const busySocks = await socks5Connect(one.port, { domain: "alpha.public.test" }, 80);
    expect(busySocks.reply).toBe(0x01);
    // Literals need no lookup.
    expect((await openConnectTunnel(one.port, `${PUBLIC_A}:80`)).response.status).toBe(200);
    hung.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await openConnectTunnel(one.port, "alpha.public.test:80")).response.status).toBe(200);
    for (const release of hung.splice(0)) release();
    for (const tunnel of [...timedOut, busy]) tunnel.socket.destroy();
    busySocks.socket.destroy();
  });
});

describe("7. no listener leaks", () => {
  test("invalid requests are rejected before listening", async () => {
    let avoidCalls = 0;
    const env = await setup({ avoidPorts: () => {
      avoidCalls += 1;
      return [];
    } });
    const bad = [
      { leaseId: "lease-bad-1", noProxy: ["a,b"] },
      { leaseId: "lease-bad-2", noProxy: "localhost" as unknown as string[] },
      { leaseId: "lease-bad-3", mode: "lan" as const, targets: [] },
      { leaseId: "lease-bad-4", mode: "lan" as const, targets: [{ address: "127.0.0.1", port: 80 }] },
      { leaseId: "lease-bad-5", mode: "bogus" as unknown as "lan", targets: [] },
    ];
    for (const request of bad) await expect(env.manager.openGrant(request as never), request.leaseId).rejects.toBeInstanceOf(EgressProxyError);
    expect(avoidCalls).toBe(0);
    expect(env.manager.reservedPorts().size).toBe(0);
    expect(env.manager.grants()).toEqual([]);
  });

  test("a failure after listening closes and unregisters the listener", async () => {
    let manager: EgressProxyManager | undefined;
    let port: number | undefined;
    const env = await setup({ avoidPorts: () => {
      port = [...manager!.reservedPorts()][0];
      throw new Error("loopback registry unavailable");
    } });
    manager = env.manager;
    await expect(env.manager.openGrant({ leaseId: "lease-after-listen" })).rejects.toBeInstanceOf(EgressProxyError);
    expect(port).toBeDefined();
    expect(await probeConnect(port!)).toBe("ECONNREFUSED");
    expect(env.manager.reservedPorts().size).toBe(0);
    // The lease can be opened once the problem is gone.
    const ok = createEgressProxyManager({ sshTool: null, networkInterfaces: () => ({}) });
    cleanups.push(() => ok.close());
    expect((await ok.openGrant({ leaseId: "lease-after-listen" })).port).toBeGreaterThan(0);
  });

  test("unsafe SSH tools are rejected when the manager is created", () => {
    expect(() => createEgressProxyManager({ sshTool: { kind: "openbsd-nc", path: "nc; id" } })).toThrow(RangeError);
  });
});

describe("8. refusal records never carry URL paths or queries", () => {
  test("URL-like SOCKS5 domains are recorded host-only, with and without a valid port", async () => {
    const env = await setup();
    const grant = await env.manager.openGrant({ leaseId: "lease-urlish" });
    const cases = [
      { domain: "evil.test/steal?token=SECRET-1", port: 80 },
      { domain: "https://user:SECRET-2@evil.test/p?q=SECRET-3", port: 443 },
      { domain: "x.test/p?token=SECRET-4", port: 0 },
      { domain: "alpha.public.test", port: 0 },
    ];
    for (const entry of cases) {
      const socks = await socks5Connect(grant.port, { domain: entry.domain }, entry.port);
      expect(socks.reply, entry.domain).not.toBe(0x00);
      socks.socket.destroy();
    }
    await waitFor(() => env.records.length === cases.length, 3_000, "records");
    expect(JSON.stringify(env.records)).not.toContain("SECRET");
    expect(env.records.map((record) => record.target)).toEqual([
      { host: "evil.test", port: 80 },
      { host: "evil.test", port: 443 },
      { host: "x.test", port: 0 },
      { host: "alpha.public.test", port: 0 },
    ]);
    expect(env.dials).toEqual([]);
  });
});
