import { describe, expect, test } from "bun:test";
import { classifyAddress, formatIpAddress, isPublicAddress, parseIpLiteral, type AddressRange } from "./address-policy.js";
import { admitEgressTarget, createDnsLookupSlots, normalizeTargetHost, sanitizeTargetHost, type EgressResolver } from "./admission.js";
import { internetPolicy } from "./destination-policy.js";
import { localNetworkSnapshot } from "./local-networks.js";

const noLocalNetworks = () => localNetworkSnapshot({});

describe("isPublicAddress", () => {
  const nonPublic: ReadonlyArray<readonly [string, AddressRange]> = [
    ["0.0.0.0", "unspecified"],
    ["0.1.2.3", "this-network"],
    ["10.0.0.1", "private"],
    ["10.255.255.255", "private"],
    ["100.64.0.1", "cgnat"],
    ["100.127.255.254", "cgnat"],
    ["127.0.0.1", "loopback"],
    ["127.8.9.10", "loopback"],
    ["169.254.169.254", "link-local"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["192.0.0.8", "ietf-protocol-assignment"],
    ["192.0.2.1", "documentation"],
    ["192.88.99.1", "deprecated-6to4-relay"],
    ["192.168.1.1", "private"],
    ["198.18.0.1", "benchmarking"],
    ["198.19.255.255", "benchmarking"],
    ["198.51.100.7", "documentation"],
    ["203.0.113.9", "documentation"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.250", "multicast"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "broadcast"],
    ["::", "unspecified"],
    ["::1", "loopback"],
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:10.0.0.1", "private"],
    ["0:0:0:0:0:ffff:a00:1", "private"],
    ["::ffff:169.254.1.1", "link-local"],
    ["::10.0.0.1", "ipv4-compatible"],
    ["::8.8.8.8", "ipv4-compatible"],
    ["64:ff9b::10.0.0.1", "private"],
    ["64:ff9b::7f00:1", "loopback"],
    ["64:ff9b:1::8.8.8.8", "nat64-local"],
    ["100::1", "discard-only"],
    ["2001::1", "teredo"],
    ["2001:2::1", "ietf-protocol-assignment"],
    ["2001:db8::1", "documentation"],
    ["2002:a00:1::1", "private"],
    ["2002:7f00:1::", "loopback"],
    ["3fff::1", "documentation"],
    ["5f00::1", "srv6-sid"],
    ["fc00::1", "unique-local"],
    ["fd12:3456::1", "unique-local"],
    ["fe80::1", "link-local"],
    ["febf::1", "link-local"],
    ["fec0::1", "site-local"],
    ["ff02::1", "multicast"],
    ["4000::1", "reserved"],
    ["1::", "reserved"],
  ];
  for (const [address, range] of nonPublic) {
    test(`${address} is not public (${range})`, () => {
      const classification = classifyAddress(address);
      expect(classification?.public).toBe(false);
      expect(classification?.range).toBe(range);
      expect(isPublicAddress(address)).toBe(false);
    });
  }

  const publicAddresses = [
    "1.1.1.1",
    "8.8.8.8",
    "100.63.255.255",
    "100.128.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.0.1.1",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
    "2606:4700:4700::1111",
    "2a00:1450:4001::200e",
    "::ffff:8.8.8.8",
    "64:ff9b::8.8.8.8",
    "2002:808:808::1",
  ];
  for (const address of publicAddresses) {
    test(`${address} is public`, () => {
      expect(isPublicAddress(address)).toBe(true);
    });
  }

  test("embedded IPv4 is reported for mapped, NAT64 and 6to4 addresses", () => {
    expect(classifyAddress("::ffff:10.0.0.1")).toMatchObject({ via: "ipv4-mapped", embeddedIpv4: "10.0.0.1", public: false });
    expect(classifyAddress("64:ff9b::a00:1")).toMatchObject({ via: "nat64", embeddedIpv4: "10.0.0.1", public: false });
    expect(classifyAddress("2002:c0a8:101::1")).toMatchObject({ via: "6to4", embeddedIpv4: "192.168.1.1", public: false });
  });

  test("zoned addresses are never public and non-IP text is not public", () => {
    expect(classifyAddress("fe80::1%en0")?.range).toBe("link-local");
    expect(classifyAddress("2606:4700::1111%en0")).toMatchObject({ public: false, range: "scoped" });
    for (const text of ["", "localhost", "example.com", "1.2.3", "01.2.3.4", "1.2.3.4%en0", "::ffff:999.1.1.1", "2130706433"]) {
      expect(isPublicAddress(text)).toBe(false);
    }
  });

  test("canonical text follows RFC 5952", () => {
    expect(classifyAddress("2001:0DB8:0000:0000:0000:0000:0000:0001")?.canonical).toBe("2001:db8::1");
    expect(classifyAddress("[2001:db8:0:1:0:0:0:1]")?.canonical).toBe("2001:db8:0:1::1");
    expect(classifyAddress("0:0:0:0:0:ffff:0a00:0001")?.canonical).toBe("::ffff:10.0.0.1");
    expect(classifyAddress("fe80:0:0:0:0:0:0:0")?.canonical).toBe("fe80::");
    expect(formatIpAddress(parseIpLiteral("1:0:0:2:0:0:0:3")!)).toBe("1:0:0:2::3");
    expect(formatIpAddress(parseIpLiteral("::")!)).toBe("::");
  });
});

describe("admitEgressTarget", () => {
  const baseDeps = (resolver: EgressResolver) => ({
    resolver,
    policy: internetPolicy({ isPublicAddress, localNetworks: noLocalNetworks }),
    dnsTimeoutMs: 1_000,
    dnsSlots: createDnsLookupSlots(100),
    signal: new AbortController().signal,
  });

  test("keeps only public answers, dials mapped IPv4 as IPv4, and refuses all-private answers", async () => {
    const answers: Record<string, string[]> = {
      "mixed.test": ["10.0.0.1", "8.8.8.8", "::1", "2606:4700:4700::1111", "8.8.8.8"],
      "mapped.test": ["::ffff:1.1.1.1"],
      "private.test": ["192.168.0.10", "fd00::1", "::ffff:10.0.0.1"],
    };
    const resolver: EgressResolver = async (host) => answers[host] ?? [];
    const mixed = await admitEgressTarget({ host: "MIXED.test.", port: 443 }, baseDeps(resolver));
    expect(mixed.allowed).toBe(true);
    if (mixed.allowed) {
      expect(mixed.target).toEqual({ host: "mixed.test", port: 443 });
      expect(mixed.addresses).toEqual([{ address: "8.8.8.8", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }]);
      expect(mixed.rejected.map((entry) => entry.range)).toEqual(["private", "loopback"]);
    }
    const mapped = await admitEgressTarget({ host: "mapped.test", port: 80 }, baseDeps(resolver));
    expect(mapped.allowed && mapped.addresses).toEqual([{ address: "1.1.1.1", family: 4 }]);
    const privateOnly = await admitEgressTarget({ host: "private.test", port: 80 }, baseDeps(resolver));
    expect(privateOnly).toMatchObject({ allowed: false, reason: "non_public_address" });
  });

  test("literals skip DNS; localhost names, bad ports and bad hosts are refused", async () => {
    let lookups = 0;
    const resolver: EgressResolver = async () => {
      lookups += 1;
      return ["8.8.8.8"];
    };
    expect(await admitEgressTarget({ host: "8.8.4.4", port: 53 }, baseDeps(resolver))).toMatchObject({ allowed: true });
    expect(await admitEgressTarget({ host: "[::1]", port: 80 }, baseDeps(resolver))).toMatchObject({ allowed: false, reason: "non_public_address" });
    expect(await admitEgressTarget({ host: "localhost", port: 80 }, baseDeps(resolver))).toMatchObject({ allowed: false, reason: "non_public_address" });
    expect(await admitEgressTarget({ host: "api.localhost", port: 80 }, baseDeps(resolver))).toMatchObject({ allowed: false, reason: "non_public_address" });
    expect(await admitEgressTarget({ host: "example.com", port: 0 }, baseDeps(resolver))).toMatchObject({ allowed: false, reason: "invalid_port" });
    expect(await admitEgressTarget({ host: "exa mple.com", port: 80 }, baseDeps(resolver))).toMatchObject({ allowed: false, reason: "invalid_target" });
    expect(await admitEgressTarget({ host: "evil.com%2f", port: 80 }, baseDeps(resolver))).toMatchObject({ allowed: false, reason: "invalid_target" });
    expect(lookups).toBe(0);
  });

  test("resolver failures and timeouts are reported, and the lookup is aborted on timeout", async () => {
    let aborted = false;
    const hanging: EgressResolver = (_host, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    });
    expect(await admitEgressTarget({ host: "slow.test", port: 80 }, { ...baseDeps(hanging), dnsTimeoutMs: 20 }))
      .toMatchObject({ allowed: false, reason: "dns_timeout" });
    expect(aborted).toBe(true);
    const failing: EgressResolver = async () => {
      throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    };
    expect(await admitEgressTarget({ host: "missing.test", port: 80 }, baseDeps(failing))).toMatchObject({ allowed: false, reason: "dns_failed" });
    expect(await admitEgressTarget({ host: "empty.test", port: 80 }, baseDeps(async () => []))).toMatchObject({ allowed: false, reason: "dns_failed" });
  });

  test("an injected predicate decides, but zoned answers are refused regardless", async () => {
    const resolver: EgressResolver = async () => ["198.51.100.7", "fe80::1%en0"];
    const admission = await admitEgressTarget({ host: "simulated.test", port: 80 }, {
      ...baseDeps(resolver),
      policy: internetPolicy({ isPublicAddress: () => true, localNetworks: noLocalNetworks }),
    });
    expect(admission.allowed && admission.addresses).toEqual([{ address: "198.51.100.7", family: 4 }]);
  });

  test("integer and hex IPv4 spellings are judged by what they resolve to", async () => {
    // getaddrinfo turns these into 127.0.0.1 (inet_aton rules); the proxy must never treat them as names that are safe.
    const seen: string[] = [];
    const resolver: EgressResolver = async (host) => {
      seen.push(host);
      return ["127.0.0.1"];
    };
    for (const host of ["2130706433", "0x7f000001", "127.1", "0177.0.0.1"]) {
      expect(await admitEgressTarget({ host, port: 80 }, baseDeps(resolver))).toMatchObject({ allowed: false, reason: "non_public_address" });
    }
    expect(seen).toEqual(["2130706433", "0x7f000001", "127.1", "0177.0.0.1"]);
  });

  test("DNS lookups hold a global slot until they really settle, not until the connection times out", async () => {
    const slots = createDnsLookupSlots(2);
    const hung: Array<() => void> = [];
    // Ignores the abort signal, like getaddrinfo: the lookup keeps running after the timeout.
    const stubborn: EgressResolver = () => new Promise((resolve) => hung.push(() => resolve(["8.8.8.8"])));
    const deps = { ...baseDeps(stubborn), dnsSlots: slots, dnsTimeoutMs: 20 };
    const first = await Promise.all([
      admitEgressTarget({ host: "a.test", port: 80 }, deps),
      admitEgressTarget({ host: "b.test", port: 80 }, deps),
    ]);
    expect(first.map((admission) => !admission.allowed && admission.reason)).toEqual(["dns_timeout", "dns_timeout"]);
    expect(slots.inFlight()).toBe(2);
    expect(await admitEgressTarget({ host: "c.test", port: 80 }, deps)).toMatchObject({ allowed: false, reason: "dns_overloaded" });
    // Literals never need a slot.
    expect(await admitEgressTarget({ host: "8.8.4.4", port: 80 }, deps)).toMatchObject({ allowed: true });
    hung.shift()!();
    await waitForMicrotasks();
    expect(slots.inFlight()).toBe(1);
    const fast: EgressResolver = async () => ["1.1.1.1"];
    expect(await admitEgressTarget({ host: "d.test", port: 80 }, { ...deps, resolver: fast })).toMatchObject({ allowed: true });
    expect(slots.inFlight()).toBe(1);
    hung.shift()!();
    await waitForMicrotasks();
    expect(slots.inFlight()).toBe(0);
  });

  test("refused targets carry a sanitized host, including invalid ports", async () => {
    const resolver: EgressResolver = async () => ["8.8.8.8"];
    const badPort = await admitEgressTarget({ host: "Example.COM", port: 0 }, baseDeps(resolver));
    expect(badPort).toMatchObject({ allowed: false, reason: "invalid_port", target: { host: "example.com", port: 0 } });
    const urlish = await admitEgressTarget({ host: "https://user:pw@evil.test/path?token=secret#frag", port: 0 }, baseDeps(resolver));
    expect(urlish).toMatchObject({ allowed: false, reason: "invalid_target", target: { host: "evil.test", port: 0 } });
    expect(sanitizeTargetHost("evil.test/collect?k=v")).toBe("evil.test");
    expect(sanitizeTargetHost("a\r\nb\u0000c")).toBe("a??b?c");
  });

  test("normalizeTargetHost", () => {
    expect(normalizeTargetHost("Example.COM.")).toBe("example.com");
    expect(normalizeTargetHost("[2001:db8::1]")).toBe("2001:db8::1");
    expect(normalizeTargetHost("[example.com]")).toBeUndefined();
    expect(normalizeTargetHost("a..b")).toBeUndefined();
    expect(normalizeTargetHost("user@host")).toBeUndefined();
    expect(normalizeTargetHost("x".repeat(64))).toBeUndefined();
  });
});

async function waitForMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
