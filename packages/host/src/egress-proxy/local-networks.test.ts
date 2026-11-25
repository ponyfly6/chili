import { describe, expect, test } from "bun:test";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { admissionCandidate } from "./admission.js";
import { internetPolicy } from "./destination-policy.js";
import { cachedLocalNetworks, localNetworkSnapshot, type NetworkInterfaceTable } from "./local-networks.js";

function entry(address: string, netmask: string, cidrPrefix?: number): NetworkInterfaceInfo {
  const family = address.includes(":") ? "IPv6" : "IPv4";
  const base = { address, netmask, mac: "00:00:00:00:00:00", internal: false, cidr: cidrPrefix === undefined ? null : `${address}/${cidrPrefix}` };
  return family === "IPv6" ? { ...base, family, scopeid: 0 } : { ...base, family };
}

const table: NetworkInterfaceTable = {
  en0: [
    entry("203.0.113.40", "255.255.255.0", 24), // a public IPv4 directly on the host
    entry("2001:db8:aa:bb::5", "ffff:ffff:ffff:ffff::", 64), // an IPv6 GUA
  ],
  en1: [entry("2001:db8:cc:dd::9", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff")], // reported /128, widened to /64
  utun0: [entry("198.51.100.77", "0.0.0.0")], // bogus /0 on a tunnel: only the address itself
};

describe("localNetworkSnapshot", () => {
  const snapshot = localNetworkSnapshot(table);

  test("own addresses and directly attached subnets are local", () => {
    for (const address of ["203.0.113.40", "203.0.113.1", "203.0.113.254", "2001:db8:aa:bb::5", "2001:db8:aa:bb:ffff::1", "2001:db8:cc:dd::1", "198.51.100.77"]) {
      expect(snapshot.contains(address), address).toBe(true);
    }
    for (const address of ["203.0.114.1", "2001:db8:aa:bc::1", "198.51.100.78", "8.8.8.8"]) {
      expect(snapshot.contains(address), address).toBe(false);
    }
  });

  test("IPv4 embedded in mapped, NAT64 and 6to4 forms is local when the IPv4 is", () => {
    expect(snapshot.contains("::ffff:203.0.113.9")).toBe(true);
    expect(snapshot.contains("64:ff9b::203.0.113.9")).toBe(true);
    expect(snapshot.contains("2002:cb00:7109::1")).toBe(true);
  });

  test("isOwnAddress only matches the interface addresses themselves", () => {
    expect(snapshot.isOwnAddress("203.0.113.40")).toBe(true);
    expect(snapshot.isOwnAddress("::ffff:203.0.113.40")).toBe(true);
    expect(snapshot.isOwnAddress("203.0.113.41")).toBe(false);
    expect(snapshot.isOwnAddress("2001:db8:aa:bb::5")).toBe(true);
    expect(snapshot.isOwnAddress("2001:db8:aa:bb::6")).toBe(false);
  });

  test("netmask is used when cidr is missing", () => {
    const fromMask = localNetworkSnapshot({ eth0: [entry("192.0.2.10", "255.255.255.192")] });
    expect(fromMask.networks[0]?.prefix).toBe(26);
    expect(fromMask.contains("192.0.2.63")).toBe(true);
    expect(fromMask.contains("192.0.2.64")).toBe(false);
  });
});

describe("internet policy with local networks", () => {
  test("public addresses on the host or its on-link subnets are refused", () => {
    const policy = internetPolicy({ isPublicAddress: () => true, localNetworks: () => localNetworkSnapshot(table) });
    expect(policy.judge(admissionCandidate("203.0.113.99", 443)!)).toBe("local-network");
    expect(policy.judge(admissionCandidate("2001:db8:aa:bb::1234", 443)!)).toBe("local-network");
    expect(policy.judge(admissionCandidate("203.0.114.1", 443)!)).toBeUndefined();
  });

  test("every address on this machine's real interfaces is refused, even if called public", () => {
    const policy = internetPolicy({ isPublicAddress: () => true, localNetworks: cachedLocalNetworks() });
    const addresses = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []).map((info) => info.address);
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) {
      const candidate = admissionCandidate(address, 443);
      if (!candidate) continue;
      expect(policy.judge(candidate), address).toBeDefined();
    }
  });

  test("snapshots are cached for the TTL and re-read afterwards", () => {
    let reads = 0;
    let now = 1_000;
    const source = cachedLocalNetworks(() => {
      reads += 1;
      return reads === 1 ? {} : table;
    }, 2_000, () => now);
    expect(source().contains("203.0.113.1")).toBe(false);
    now += 1_999;
    expect(source().contains("203.0.113.1")).toBe(false);
    now += 1;
    expect(source().contains("203.0.113.1")).toBe(true);
    expect(reads).toBe(2);
  });
});
