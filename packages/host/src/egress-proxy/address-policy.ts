import { isIPv4, isIPv6 } from "node:net";

/**
 * Public-address classification for the managed egress proxy (design §5, §5.1).
 *
 * The proxy only dials addresses this module classifies as public. Everything
 * that can reach the host itself, the local network, or a special-purpose block
 * is refused, including IPv6 forms that embed such an IPv4 address.
 * Classification is purely syntactic: it never resolves DNS.
 */

export type AddressRange =
  | "public"
  | "unspecified"
  | "this-network"
  | "loopback"
  | "private"
  | "cgnat"
  | "link-local"
  | "ietf-protocol-assignment"
  | "documentation"
  | "benchmarking"
  | "deprecated-6to4-relay"
  | "multicast"
  | "broadcast"
  | "reserved"
  | "ipv4-compatible"
  | "nat64-local"
  | "discard-only"
  | "teredo"
  | "srv6-sid"
  | "unique-local"
  | "site-local"
  | "scoped";

export interface ParsedIpAddress {
  family: 4 | 6;
  /** 4 bytes for IPv4, 16 bytes for IPv6. */
  bytes: Uint8Array;
  /** IPv6 zone identifier (`fe80::1%en0`), if present. */
  zone?: string;
}

export interface AddressClassification {
  /** RFC 5952 text (IPv4-mapped addresses keep the dotted tail). */
  canonical: string;
  family: 4 | 6;
  public: boolean;
  /** The special-purpose block that decided the result, or `public`. */
  range: AddressRange;
  /** The IPv4 address carried by an IPv4-mapped, NAT64, or 6to4 IPv6 address. */
  embeddedIpv4?: string;
  via?: "ipv4-mapped" | "nat64" | "6to4";
}

/** Parses an IPv4 or IPv6 literal (brackets and zone allowed). Returns undefined for anything else. */
export function parseIpLiteral(text: string): ParsedIpAddress | undefined {
  let value = text.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  let zone: string | undefined;
  const percent = value.indexOf("%");
  if (percent >= 0) {
    zone = value.slice(percent + 1);
    value = value.slice(0, percent);
    if (!zone || !/^[A-Za-z0-9._-]{1,64}$/.test(zone)) return undefined;
  }
  if (isIPv4(value)) {
    if (zone !== undefined) return undefined;
    return { family: 4, bytes: Uint8Array.from(value.split(".").map(Number)) };
  }
  if (!isIPv6(value)) return undefined;
  const bytes = parseIpv6Bytes(value);
  if (!bytes) return undefined;
  return zone === undefined ? { family: 6, bytes } : { family: 6, bytes, zone };
}

/** Canonical text for a parsed address (zone dropped). */
export function formatIpAddress(address: Pick<ParsedIpAddress, "family" | "bytes">): string {
  const { bytes } = address;
  if (address.family === 4) return Array.from(bytes).join(".");
  if (isIpv4Mapped(bytes)) return `::ffff:${formatIpv4(bytes, 12)}`;
  const groups: number[] = [];
  for (let index = 0; index < 16; index += 2) groups.push(((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0));
  // RFC 5952 §4.2: compress the longest run (length >= 2) of zero groups, the first on ties.
  let bestStart = -1;
  let bestLength = 0;
  for (let start = 0; start < 8;) {
    if (groups[start] !== 0) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < 8 && groups[end] === 0) end += 1;
    if (end - start > bestLength) {
      bestStart = start;
      bestLength = end - start;
    }
    start = end;
  }
  const hex = groups.map((group) => group.toString(16));
  if (bestLength < 2) return hex.join(":");
  return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLength).join(":")}`;
}

/** Classifies an IP literal. Returns undefined when the text is not an IP address. */
export function classifyAddress(text: string): AddressClassification | undefined {
  const parsed = parseIpLiteral(text);
  return parsed ? classifyParsedAddress(parsed) : undefined;
}

/** True only for globally routable unicast addresses; non-IP text is never public. */
export function isPublicAddress(text: string): boolean {
  return classifyAddress(text)?.public ?? false;
}

export function classifyParsedAddress(address: ParsedIpAddress): AddressClassification {
  const canonical = formatIpAddress(address);
  const result = address.family === 4
    ? classifyIpv4(address.bytes, canonical)
    : classifyIpv6(address.bytes, canonical);
  // A zone only makes sense for scoped (link-local) addresses; never treat a zoned address as public.
  if (address.zone !== undefined && result.public) return { ...result, public: false, range: "scoped" };
  return result;
}

const IPV4_RANGES: ReadonlyArray<readonly [base: readonly [number, number, number, number], prefix: number, range: AddressRange]> = [
  [[0, 0, 0, 0], 32, "unspecified"],
  [[0, 0, 0, 0], 8, "this-network"], // RFC 1122
  [[10, 0, 0, 0], 8, "private"], // RFC 1918
  [[100, 64, 0, 0], 10, "cgnat"], // RFC 6598
  [[127, 0, 0, 0], 8, "loopback"],
  [[169, 254, 0, 0], 16, "link-local"], // RFC 3927
  [[172, 16, 0, 0], 12, "private"],
  [[192, 0, 0, 0], 24, "ietf-protocol-assignment"], // RFC 6890
  [[192, 0, 2, 0], 24, "documentation"], // TEST-NET-1, RFC 5737
  [[192, 88, 99, 0], 24, "deprecated-6to4-relay"], // RFC 7526
  [[192, 168, 0, 0], 16, "private"],
  [[198, 18, 0, 0], 15, "benchmarking"], // RFC 2544
  [[198, 51, 100, 0], 24, "documentation"], // TEST-NET-2
  [[203, 0, 113, 0], 24, "documentation"], // TEST-NET-3
  [[224, 0, 0, 0], 4, "multicast"],
  [[255, 255, 255, 255], 32, "broadcast"],
  [[240, 0, 0, 0], 4, "reserved"], // RFC 1112
];

function classifyIpv4(bytes: Uint8Array, canonical: string): AddressClassification {
  for (const [base, prefix, range] of IPV4_RANGES) {
    if (prefixMatches(bytes, 0, Uint8Array.from(base), prefix)) return { canonical, family: 4, public: false, range };
  }
  return { canonical, family: 4, public: true, range: "public" };
}

interface Ipv6Range {
  base: Uint8Array;
  prefix: number;
  range: AddressRange;
}

function ipv6Range(text: string, prefix: number, range: AddressRange): Ipv6Range {
  const base = parseIpv6Bytes(text);
  if (!base) throw new Error(`invalid IPv6 range literal ${text}`);
  return { base, prefix, range };
}

// Checked in order; embedding forms (mapped, NAT64, 6to4) are handled before this table.
const IPV6_RANGES: readonly Ipv6Range[] = [
  ipv6Range("::", 128, "unspecified"),
  ipv6Range("::1", 128, "loopback"),
  ipv6Range("::", 96, "ipv4-compatible"), // deprecated, RFC 4291 §2.5.5.1
  ipv6Range("64:ff9b:1::", 48, "nat64-local"), // RFC 8215
  ipv6Range("100::", 64, "discard-only"), // RFC 6666
  ipv6Range("2001::", 32, "teredo"), // RFC 4380
  ipv6Range("2001::", 23, "ietf-protocol-assignment"), // RFC 2928
  ipv6Range("2001:db8::", 32, "documentation"), // RFC 3849
  ipv6Range("3fff::", 20, "documentation"), // RFC 9637
  ipv6Range("5f00::", 16, "srv6-sid"), // RFC 9602
  ipv6Range("fc00::", 7, "unique-local"), // RFC 4193
  ipv6Range("fe80::", 10, "link-local"),
  ipv6Range("fec0::", 10, "site-local"), // deprecated, RFC 3879
  ipv6Range("ff00::", 8, "multicast"),
];

const IPV6_NAT64_WELL_KNOWN = ipv6Range("64:ff9b::", 96, "public");
const IPV6_6TO4 = ipv6Range("2002::", 16, "public");
const IPV6_GLOBAL_UNICAST = ipv6Range("2000::", 3, "public");

function classifyIpv6(bytes: Uint8Array, canonical: string): AddressClassification {
  if (isIpv4Mapped(bytes)) return embedded(canonical, bytes.subarray(12, 16), "ipv4-mapped");
  if (prefixMatches(bytes, 0, IPV6_NAT64_WELL_KNOWN.base, IPV6_NAT64_WELL_KNOWN.prefix)) {
    return embedded(canonical, bytes.subarray(12, 16), "nat64");
  }
  if (prefixMatches(bytes, 0, IPV6_6TO4.base, IPV6_6TO4.prefix)) return embedded(canonical, bytes.subarray(2, 6), "6to4");
  for (const { base, prefix, range } of IPV6_RANGES) {
    if (prefixMatches(bytes, 0, base, prefix)) return { canonical, family: 6, public: false, range };
  }
  // Only 2000::/3 is allocated as global unicast; everything else is IETF reserved.
  if (!prefixMatches(bytes, 0, IPV6_GLOBAL_UNICAST.base, IPV6_GLOBAL_UNICAST.prefix)) {
    return { canonical, family: 6, public: false, range: "reserved" };
  }
  return { canonical, family: 6, public: true, range: "public" };
}

function embedded(canonical: string, ipv4: Uint8Array, via: NonNullable<AddressClassification["via"]>): AddressClassification {
  const embeddedIpv4 = formatIpv4(ipv4, 0);
  const inner = classifyIpv4(ipv4, embeddedIpv4);
  return { canonical, family: 6, public: inner.public, range: inner.range, embeddedIpv4, via };
}

function isIpv4Mapped(bytes: Uint8Array): boolean {
  for (let index = 0; index < 10; index += 1) if (bytes[index] !== 0) return false;
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

function prefixMatches(bytes: Uint8Array, offset: number, base: Uint8Array, prefix: number): boolean {
  let remaining = prefix;
  for (let index = 0; remaining > 0; index += 1) {
    const take = Math.min(8, remaining);
    const mask = (0xff << (8 - take)) & 0xff;
    if ((((bytes[offset + index] ?? 0) ^ (base[index] ?? 0)) & mask) !== 0) return false;
    remaining -= take;
  }
  return true;
}

function formatIpv4(bytes: Uint8Array, offset: number): string {
  return `${bytes[offset] ?? 0}.${bytes[offset + 1] ?? 0}.${bytes[offset + 2] ?? 0}.${bytes[offset + 3] ?? 0}`;
}

function parseIpv6Bytes(input: string): Uint8Array | undefined {
  let value = input.toLowerCase();
  const lastColon = value.lastIndexOf(":");
  const tail = value.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!isIPv4(tail)) return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = tail.split(".").map(Number);
    value = `${value.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const groups = [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...right];
  const bytes = new Uint8Array(16);
  for (const [index, group] of groups.entries()) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    const number = Number.parseInt(group, 16);
    bytes[index * 2] = number >> 8;
    bytes[index * 2 + 1] = number & 0xff;
  }
  return bytes;
}
