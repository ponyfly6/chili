import { classifyAddress, type AddressRange } from "./address-policy.js";
import { admissionCandidate, type DestinationPolicy, type EgressAddressPredicate } from "./admission.js";
import type { LocalNetworkSource } from "./local-networks.js";

/** Destination policies for the two grant kinds served by the proxy (design §5). */

/**
 * `internet`: any public address, except the host's own addresses and every
 * subnet it is directly attached to (a public IPv4 on the host, IPv6 GUA
 * neighbours in the on-link /64). Scoped (zoned) addresses are never public.
 */
export function internetPolicy(options: { isPublicAddress: EgressAddressPredicate; localNetworks: LocalNetworkSource }): DestinationPolicy {
  return {
    kind: "internet",
    refusal: "non_public_address",
    judge(candidate) {
      const { classification, dial } = candidate;
      if (candidate.zone !== undefined) return "scoped";
      if (!options.isPublicAddress(classification.canonical)) return classification.range;
      if (dial.address !== classification.canonical && !options.isPublicAddress(dial.address)) return classification.range;
      const local = options.localNetworks();
      if (local.contains(dial.address) || local.contains(classification.canonical)) return "local-network";
      return undefined;
    },
  };
}

export interface LanTarget {
  /** IP literal (IPv4, IPv6, IPv4-mapped; IPv6 link-local needs `%zone`). Host names are not accepted. */
  address: string;
  port: number;
}

export interface NormalizedLanTarget {
  /** Comparison and dial key: canonical text, mapped IPv4 as IPv4, zone kept. */
  address: string;
  family: 4 | 6;
  port: number;
  /** `192.168.1.5:8080` / `[fe80::1%en0]:22`. */
  label: string;
}

/** Ranges that are genuinely a local network (design §5 `lan`); loopback has its own grant kind. */
const LAN_RANGES: ReadonlySet<AddressRange> = new Set<AddressRange>(["private", "link-local", "unique-local"]);

/** Validates one approved LAN target; the error message is safe to show. */
export function normalizeLanTarget(
  target: LanTarget,
  localNetworks: LocalNetworkSource,
): { ok: true; target: NormalizedLanTarget } | { ok: false; message: string } {
  if (!target || typeof target.address !== "string") return { ok: false, message: "a LAN target needs an IP address" };
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) {
    return { ok: false, message: `LAN target port must be 1-65535 (got ${String(target.port).slice(0, 16)})` };
  }
  const shown = target.address.replace(/[^\x21-\x7e]/g, "?").slice(0, 64);
  const candidate = admissionCandidate(target.address.trim(), target.port);
  if (!candidate) return { ok: false, message: `LAN target ${shown} is not an IP literal` };
  const range = classifyAddress(candidate.dial.address)?.range;
  if (!range || !LAN_RANGES.has(range)) {
    return { ok: false, message: `LAN target ${shown} is ${range ?? "invalid"}; only private, link-local and unique-local addresses can be granted` };
  }
  if (candidate.zone !== undefined && !(candidate.dial.family === 6 && range === "link-local")) {
    return { ok: false, message: `LAN target ${shown}: a zone is only valid on IPv6 link-local addresses` };
  }
  if (candidate.dial.family === 6 && range === "link-local" && candidate.zone === undefined) {
    return { ok: false, message: `LAN target ${shown}: IPv6 link-local addresses need a zone, for example fe80::1%en0` };
  }
  if (localNetworks().isOwnAddress(candidate.dial.address)) {
    return { ok: false, message: `LAN target ${shown} is an address of this machine; local services need a loopback grant` };
  }
  const { address, family } = candidate.dial;
  const label = family === 6 ? `[${address}]:${target.port}` : `${address}:${target.port}`;
  return { ok: true, target: { address, family, port: target.port, label } };
}

/**
 * `lan`: exactly the approved literal `address:port` pairs. A host name passes
 * only if it resolves to an approved address, and only that address is dialed.
 * The host's own addresses stay refused even if they appear later (re-checked per dial).
 */
export function lanPolicy(options: { targets: readonly NormalizedLanTarget[]; localNetworks: LocalNetworkSource }): DestinationPolicy {
  const approved = new Set(options.targets.map((target) => `${target.address}|${target.port}`));
  return {
    kind: "lan",
    refusal: "not_approved_target",
    judge(candidate) {
      if (!approved.has(`${candidate.dial.address}|${candidate.port}`)) return "not-approved";
      const range = classifyAddress(candidate.dial.address)?.range;
      if (!range || !LAN_RANGES.has(range)) return range ?? "invalid";
      if (options.localNetworks().isOwnAddress(candidate.dial.address)) return "own-address";
      return undefined;
    },
  };
}

/** One port for a command that holds both an internet grant and approved LAN targets. */
export function unionPolicy(internet: DestinationPolicy, lan: DestinationPolicy): DestinationPolicy {
  return {
    kind: "internet+lan",
    refusal: internet.refusal,
    judge(candidate) {
      const internetRefusal = internet.judge(candidate);
      if (internetRefusal === undefined) return undefined;
      const lanRefusal = lan.judge(candidate);
      if (lanRefusal === undefined) return undefined;
      return lanRefusal === "not-approved" ? internetRefusal : lanRefusal;
    },
  };
}
