import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { isPublicAddress, parseIpLiteral } from "./address-policy.js";
import type { EgressResolver } from "./admission.js";
import type { EgressConnectionRecord } from "./connection.js";
import { directConnector, type EgressUpstreamConnector } from "./connector.js";
import { createEgressProxyManager, EgressProxyError, type EgressProxyManager } from "./manager.js";
import {
  openConnectTunnel,
  proxyExchange,
  socks5Connect,
  startOrigin,
  startTrap,
  tunnelRequest,
  waitFor,
  type OriginServer,
  type TrapServer,
} from "./test-harness.js";

/**
 * `mode: "lan"` grants (design §5 `lan`, served by the proxy on macOS where
 * Seatbelt cannot allow LAN addresses). The connector maps the approved LAN
 * address:port pairs to local origins; every other dial lands on a trap.
 */

const LAN = "10.20.30.40";
const LAN_PORT = 8080;
const ULA = "fd00::1";
const PUBLIC_A = "198.51.100.10";

let originLan: OriginServer;
let originUla: OriginServer;
let originPublic: OriginServer;
let trap: TrapServer;
let dials: string[];
let records: EgressConnectionRecord[];
let manager: EgressProxyManager;

beforeEach(async () => {
  originLan = await startOrigin("LAN");
  originUla = await startOrigin("ULA");
  originPublic = await startOrigin("PUBLIC");
  trap = await startTrap();
  dials = [];
  records = [];
  const routes = new Map<string, number>([
    [`${LAN}|${LAN_PORT}`, originLan.port],
    [`${ULA}|22`, originUla.port],
    [`fe80::1%lo0|${LAN_PORT}`, originLan.port],
    [`${PUBLIC_A}|443`, originPublic.port],
  ]);
  const connect: EgressUpstreamConnector = (request) => {
    dials.push(`${request.address}|${request.port}`);
    return directConnector({ ...request, address: "127.0.0.1", family: 4, port: routes.get(`${request.address}|${request.port}`) ?? trap.port });
  };
  const answers: Record<string, string[]> = {
    "nas.lan.test": [LAN],
    "nas-mixed.lan.test": ["10.20.30.99", LAN],
    "printer.lan.test": ["10.20.30.99"],
    "alpha.public.test": [PUBLIC_A],
  };
  const resolver: EgressResolver = async (host) => {
    const answer = answers[host];
    if (!answer) throw new Error(`ENOTFOUND ${host}`);
    return answer;
  };
  manager = createEgressProxyManager({
    resolver,
    connect,
    isPublicAddress: (address) => address === PUBLIC_A || isPublicAddress(address),
    sshTool: null,
    // The host itself sits in 10.20.30.0/24 at .1 (so .40 is a neighbour, .1 is "own").
    networkInterfaces: () => ({ en0: [{ address: "10.20.30.1", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "10.20.30.1/24" }] }),
    onConnection: (record) => records.push(record),
  });
});

afterEach(async () => {
  await manager.close();
  await Promise.all([originLan.close(), originUla.close(), originPublic.close(), trap.close()]);
});

function v6(address: string): Uint8Array {
  return parseIpLiteral(address)!.bytes;
}

describe("LAN grant reaches exactly the approved address:port", () => {
  test("the approved target is reachable through CONNECT, plain HTTP and SOCKS5 (IPv4 and by name)", async () => {
    const grant = await manager.openGrant({ leaseId: "lease-lan", mode: "lan", targets: [{ address: LAN, port: LAN_PORT }] });
    expect(grant.mode).toBe("lan");
    const tunnel = await openConnectTunnel(grant.port, `${LAN}:${LAN_PORT}`);
    expect(tunnel.response.status).toBe(200);
    expect((await tunnelRequest(tunnel.socket, LAN, "/connect", true)).body).toStartWith("origin=LAN GET /connect");
    tunnel.socket.destroy();
    expect((await proxyExchange(grant.port, `GET http://${LAN}:${LAN_PORT}/forward HTTP/1.1\r\nHost: x\r\n\r\n`)).body)
      .toStartWith("origin=LAN GET /forward");
    for (const address of [{ ipv4: LAN }, { domain: "nas.lan.test" }, { domain: "nas-mixed.lan.test" }]) {
      const socks = await socks5Connect(grant.port, address, LAN_PORT);
      expect(socks.reply, JSON.stringify(address)).toBe(0x00);
      expect((await tunnelRequest(socks.socket, "nas", "/socks", true)).body).toStartWith("origin=LAN GET /socks");
      socks.socket.destroy();
    }
    expect(new Set(dials)).toEqual(new Set([`${LAN}|${LAN_PORT}`]));
    expect(trap.connections()).toBe(0);
  });

  test("adjacent ports, other private addresses, loopback and public addresses are refused without a dial", async () => {
    const grant = await manager.openGrant({ leaseId: "lease-lan-deny", mode: "lan", targets: [{ address: LAN, port: LAN_PORT }] });
    const refused = [
      `${LAN}:${LAN_PORT + 1}`, // adjacent port
      `${LAN}:${LAN_PORT - 1}`,
      `10.20.30.41:${LAN_PORT}`, // neighbour address
      `192.168.1.1:${LAN_PORT}`, // other private
      `[fd00::2]:${LAN_PORT}`,
      `127.0.0.1:${LAN_PORT}`, // loopback
      `10.20.30.1:${LAN_PORT}`, // the host itself
      `${PUBLIC_A}:443`, // public
      "alpha.public.test:443",
      `printer.lan.test:${LAN_PORT}`, // a name that resolves elsewhere
    ];
    for (const target of refused) {
      const tunnel = await openConnectTunnel(grant.port, target);
      expect(tunnel.response.status, target).toBe(403);
      expect(tunnel.response.headers["x-chili-egress-reason"], target).toBe("not_approved_target");
      tunnel.socket.destroy();
      expect((await proxyExchange(grant.port, `GET http://${target}/ HTTP/1.1\r\nHost: x\r\n\r\n`)).status, target).toBe(403);
    }
    for (const [address, port] of [[{ ipv4: LAN }, LAN_PORT + 1], [{ ipv4: "10.20.30.41" }, LAN_PORT], [{ ipv4: PUBLIC_A }, 443], [{ domain: "alpha.public.test" }, 443]] as const) {
      const socks = await socks5Connect(grant.port, address, port);
      expect(socks.reply, JSON.stringify(address)).toBe(0x02);
      socks.socket.destroy();
    }
    expect(dials).toEqual([]);
    expect(trap.connections()).toBe(0);
    expect(originPublic.connections()).toBe(0);
  });

  test("addresses are compared in canonical form (mapped IPv4, IPv6 case and compression)", async () => {
    const grant = await manager.openGrant({
      leaseId: "lease-lan-canonical",
      mode: "lan",
      targets: [{ address: `::ffff:${LAN}`, port: LAN_PORT }, { address: "FD00:0:0:0:0:0:0:0001", port: 22 }],
    });
    expect(grant.lanTargets.map((target) => target.label)).toEqual([`${LAN}:${LAN_PORT}`, "[fd00::1]:22"]);
    expect((await openConnectTunnel(grant.port, `${LAN}:${LAN_PORT}`)).response.status).toBe(200);
    expect((await openConnectTunnel(grant.port, `[::ffff:${LAN}]:${LAN_PORT}`)).response.status).toBe(200);
    expect((await openConnectTunnel(grant.port, "[FD00::1]:22")).response.status).toBe(200);
    const socks = await socks5Connect(grant.port, { ipv6: v6("fd00:0000::0001") }, 22);
    expect(socks.reply).toBe(0x00);
    expect((await tunnelRequest(socks.socket, "ula", "/", true)).body).toStartWith("origin=ULA");
    socks.socket.destroy();
    expect(new Set(dials)).toEqual(new Set([`${LAN}|${LAN_PORT}`, `${ULA}|22`]));
  });

  test("IPv6 link-local targets need a zone and match only that zone", async () => {
    await expect(manager.openGrant({ leaseId: "lease-ll-nozone", mode: "lan", targets: [{ address: "fe80::1", port: LAN_PORT }] }))
      .rejects.toThrow(/need a zone/);
    const grant = await manager.openGrant({ leaseId: "lease-ll", mode: "lan", targets: [{ address: "fe80::1%lo0", port: LAN_PORT }] });
    expect((await openConnectTunnel(grant.port, `[fe80::1%lo0]:${LAN_PORT}`)).response.status).toBe(200);
    expect((await openConnectTunnel(grant.port, `[fe80::1%en0]:${LAN_PORT}`)).response.status).toBe(403);
    expect((await openConnectTunnel(grant.port, `[fe80::1]:${LAN_PORT}`)).response.status).toBe(403);
  });
});

describe("LAN grant approval and separation", () => {
  test("only private, link-local and ULA addresses that are not this machine can be approved", async () => {
    const invalid = [
      { address: "127.0.0.1", port: 80 },
      { address: "::1", port: 80 },
      { address: "8.8.8.8", port: 53 },
      { address: "100.64.0.1", port: 80 },
      { address: "224.0.0.251", port: 5353 },
      { address: "10.20.30.1", port: 80 }, // own interface address
      { address: "nas.lan.test", port: 80 }, // names are not approvable
      { address: "10.0.0.1", port: 0 },
      { address: "10.0.0.1%en0", port: 80 },
    ];
    for (const target of invalid) {
      await expect(manager.openGrant({ leaseId: `lease-${target.address}-${target.port}`, mode: "lan", targets: [target] }), target.address)
        .rejects.toBeInstanceOf(EgressProxyError);
    }
    expect(manager.reservedPorts().size).toBe(0);
    for (const address of ["10.1.2.3", "172.16.0.9", "192.168.50.2", "169.254.10.10", "fd12:3456::7", "fe80::99%en0"]) {
      const grant = await manager.openGrant({ leaseId: `lease-ok-${address}`, mode: "lan", targets: [{ address, port: 80 }] });
      await grant.close();
    }
  });

  test("each LAN grant has its own port; internet grants cannot reach LAN targets and vice versa", async () => {
    const lan = await manager.openGrant({ leaseId: "lease-lan-sep", mode: "lan", targets: [{ address: LAN, port: LAN_PORT }] });
    const otherLan = await manager.openGrant({ leaseId: "lease-lan-other", mode: "lan", targets: [{ address: ULA, port: 22 }] });
    const internet = await manager.openGrant({ leaseId: "lease-internet-sep" });
    expect(new Set([lan.port, otherLan.port, internet.port]).size).toBe(3);
    expect((await openConnectTunnel(internet.port, `${LAN}:${LAN_PORT}`)).response.status).toBe(403);
    expect((await openConnectTunnel(otherLan.port, `${LAN}:${LAN_PORT}`)).response.status).toBe(403);
    expect((await openConnectTunnel(lan.port, `${PUBLIC_A}:443`)).response.status).toBe(403);
    expect((await openConnectTunnel(internet.port, `${PUBLIC_A}:443`)).response.status).toBe(200);
    await lan.close();
    expect((await openConnectTunnel(otherLan.port, `[${ULA}]:22`)).response.status).toBe(200);
  });

  test("an internet grant may also carry approved LAN targets on the same port", async () => {
    const grant = await manager.openGrant({ leaseId: "lease-union", lanTargets: [{ address: LAN, port: LAN_PORT }] });
    expect(grant.mode).toBe("internet");
    expect((await openConnectTunnel(grant.port, `${PUBLIC_A}:443`)).response.status).toBe(200);
    expect((await openConnectTunnel(grant.port, `${LAN}:${LAN_PORT}`)).response.status).toBe(200);
    expect((await openConnectTunnel(grant.port, `${LAN}:${LAN_PORT + 1}`)).response.status).toBe(403);
    expect((await openConnectTunnel(grant.port, `192.168.1.1:${LAN_PORT}`)).response.status).toBe(403);
    expect(grant.grants.map((summary) => summary.kind)).toEqual(["internet", "lan", "internet"]);
  });

  test("env and grant summaries describe what the LAN grant really opens", async () => {
    const grant = await manager.openGrant({
      leaseId: "lease-lan-env",
      mode: "lan",
      targets: [{ address: LAN, port: LAN_PORT }, { address: ULA, port: 22 }],
    });
    expect(grant.env.HTTPS_PROXY).toBe(`http://127.0.0.1:${grant.port}`);
    expect(grant.env.ALL_PROXY).toBe(`socks5h://127.0.0.1:${grant.port}`);
    expect(grant.grants.slice(0, 2)).toEqual([
      { kind: "lan", label: `仅认代理的客户端（HTTP/HTTPS/SOCKS5）可连接 ${LAN}:${LAN_PORT}；UDP、mDNS 和入站不可用` },
      { kind: "lan", label: "仅认代理的客户端（HTTP/HTTPS/SOCKS5）可连接 [fd00::1]:22；UDP、mDNS 和入站不可用" },
    ]);
    expect(manager.grants().find((info) => info.leaseId === "lease-lan-env")?.mode).toBe("lan");
    const refused = await openConnectTunnel(grant.port, `10.20.30.99:${LAN_PORT}`);
    refused.socket.destroy();
    await waitFor(() => records.length === 1, 3_000, "record");
    expect(records[0]).toMatchObject({ leaseId: "lease-lan-env", decision: "denied", reason: "not_approved_target" });
    expect(records[0]?.rejectedAddresses).toEqual([{ address: "10.20.30.99", range: "not-approved" }]);
  });
});
