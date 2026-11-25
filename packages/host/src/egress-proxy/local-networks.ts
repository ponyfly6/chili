import { networkInterfaces as osNetworkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { classifyAddress, parseIpLiteral, type ParsedIpAddress } from "./address-policy.js";

/**
 * The host's own addresses and the subnets it is directly attached to.
 *
 * A globally routable address can still be local: the host's own public IPv4
 * or IPv6 GUA, or a LAN neighbour inside the same on-link prefix (with IPv6
 * every device in the /64 usually has a GUA). The internet grant must not reach
 * those, so the proxy refuses any destination inside these networks even when
 * the address policy calls it public (design §5: LAN targets need their own grant).
 */

export type NetworkInterfaceTable = NodeJS.Dict<NetworkInterfaceInfo[]>;

export interface LocalNetwork {
  family: 4 | 6;
  /** The interface address itself. */
  base: Uint8Array;
  prefix: number;
  /** For diagnostics only. */
  interfaceName: string;
}

export interface LocalNetworkSnapshot {
  readonly networks: readonly LocalNetwork[];
  /** True when the IP literal is one of the host's addresses or inside a directly attached subnet. */
  contains(address: string): boolean;
  /** True when the IP literal is one of the host's own interface addresses. */
  isOwnAddress(address: string): boolean;
}

/** A source of snapshots; called before each admission and each dial attempt. */
export type LocalNetworkSource = () => LocalNetworkSnapshot;

/**
 * Builds the snapshot from an `os.networkInterfaces()` table.
 * IPv4 uses the reported prefix; a prefix shorter than /8 (bogus on-link
 * claims such as VPN `/0`) is narrowed to the address itself. IPv6 subnets are
 * widened to at least /64, the standard on-link size for GUAs.
 */
export function localNetworkSnapshot(table: NetworkInterfaceTable): LocalNetworkSnapshot {
  const networks: LocalNetwork[] = [];
  for (const [interfaceName, entries] of Object.entries(table)) {
    for (const entry of entries ?? []) {
      const parsed = parseIpLiteral(entry.address);
      if (!parsed) continue;
      const reported = prefixFromEntry(entry, parsed.family);
      const prefix = parsed.family === 4
        ? (reported !== undefined && reported >= 8 ? reported : 32)
        : Math.min(reported !== undefined && reported >= 16 ? reported : 64, 64);
      networks.push({ family: parsed.family, base: parsed.bytes, prefix, interfaceName });
    }
  }
  return {
    networks,
    contains(address: string): boolean {
      const parsed = parseIpLiteral(address);
      if (!parsed) return false;
      if (matchesAny(networks, parsed)) return true;
      // IPv4 carried inside IPv6 (mapped, NAT64, 6to4) is local if the IPv4 is.
      const embedded = classifyAddress(address)?.embeddedIpv4;
      const inner = embedded ? parseIpLiteral(embedded) : undefined;
      return inner ? matchesAny(networks, inner) : false;
    },
    isOwnAddress(address: string): boolean {
      const parsed = parseIpLiteral(address);
      if (!parsed) return false;
      const embedded = classifyAddress(address)?.embeddedIpv4;
      const candidates = [parsed, ...(embedded ? [parseIpLiteral(embedded)!] : [])];
      return candidates.some((candidate) => networks.some((network) =>
        network.family === candidate.family && prefixMatches(candidate.bytes, network.base, candidate.family === 4 ? 32 : 128)));
    },
  };
}

/** Reads `os.networkInterfaces()` at most once per `ttlMs` (interfaces change rarely; a few seconds is enough). */
export function cachedLocalNetworks(
  read: () => NetworkInterfaceTable = osNetworkInterfaces,
  ttlMs = 2_000,
  now: () => number = Date.now,
): LocalNetworkSource {
  let cached: { at: number; snapshot: LocalNetworkSnapshot } | undefined;
  return () => {
    const time = now();
    if (!cached || time - cached.at >= ttlMs) {
      let table: NetworkInterfaceTable;
      try {
        table = read();
      } catch {
        // Keep the last known snapshot rather than silently allowing everything.
        if (cached) return cached.snapshot;
        table = {};
      }
      cached = { at: time, snapshot: localNetworkSnapshot(table) };
    }
    return cached.snapshot;
  };
}

function matchesAny(networks: readonly LocalNetwork[], address: ParsedIpAddress): boolean {
  return networks.some((network) => network.family === address.family && prefixMatches(address.bytes, network.base, network.prefix));
}

function prefixFromEntry(entry: NetworkInterfaceInfo, family: 4 | 6): number | undefined {
  const fromCidr = entry.cidr ? Number(entry.cidr.slice(entry.cidr.lastIndexOf("/") + 1)) : Number.NaN;
  if (Number.isInteger(fromCidr) && fromCidr >= 0 && fromCidr <= (family === 4 ? 32 : 128)) return fromCidr;
  const mask = parseIpLiteral(entry.netmask);
  if (!mask || mask.family !== family) return undefined;
  let prefix = 0;
  for (const byte of mask.bytes) {
    if (byte === 0xff) {
      prefix += 8;
      continue;
    }
    // Count leading ones of the first partial byte; a non-contiguous mask stops there.
    let bits = byte;
    while (bits & 0x80) {
      prefix += 1;
      bits = (bits << 1) & 0xff;
    }
    break;
  }
  return prefix;
}

function prefixMatches(bytes: Uint8Array, base: Uint8Array, prefix: number): boolean {
  let remaining = prefix;
  for (let index = 0; remaining > 0; index += 1) {
    const take = Math.min(8, remaining);
    const mask = (0xff << (8 - take)) & 0xff;
    if ((((bytes[index] ?? 0) ^ (base[index] ?? 0)) & mask) !== 0) return false;
    remaining -= take;
  }
  return true;
}
