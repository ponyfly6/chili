import { lookup } from "node:dns/promises";
import { classifyParsedAddress, formatIpAddress, parseIpLiteral, type AddressRange } from "./address-policy.js";

/**
 * Per-connection admission: resolve once, keep only public addresses, and hand
 * the dialer the resolved IPs so a second DNS answer can never change where the
 * bytes go (DNS rebinding, design §5.1).
 */

/** Resolves a host name to IP literals. Must not be called for IP literals. */
export type EgressResolver = (hostname: string, options: { signal: AbortSignal }) => Promise<readonly string[]>;

/** Decides whether a canonical IP literal may be dialed. Defaults to `isPublicAddress`. */
export type EgressAddressPredicate = (address: string) => boolean;

export type EgressDenyReason =
  | "invalid_target"
  | "invalid_port"
  | "non_public_address"
  | "dns_failed"
  | "dns_timeout";

export interface EgressTarget {
  /** Host name or IP literal as the client asked for it (brackets removed). */
  host: string;
  port: number;
}

export interface AdmittedAddress {
  /** Literal to dial; IPv4-mapped IPv6 is dialed as plain IPv4. */
  address: string;
  family: 4 | 6;
}

export interface RejectedAddress {
  address: string;
  range: AddressRange | "invalid";
}

export type EgressAdmission =
  | { allowed: true; target: EgressTarget; addresses: readonly AdmittedAddress[]; rejected: readonly RejectedAddress[] }
  | { allowed: false; target: EgressTarget; reason: EgressDenyReason; rejected: readonly RejectedAddress[] };

export interface AdmissionDependencies {
  resolver: EgressResolver;
  isPublicAddress: EgressAddressPredicate;
  dnsTimeoutMs: number;
  signal: AbortSignal;
}

export const systemResolver: EgressResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
};

const HOSTNAME_PATTERN = /^[a-z0-9_](?:[a-z0-9_-]{0,62})(?:\.[a-z0-9_](?:[a-z0-9_-]{0,62}))*$/;

/** Lower-cases, strips one trailing dot and surrounding brackets; undefined when not a usable host. */
export function normalizeTargetHost(raw: string): string | undefined {
  let host = raw.trim();
  if (host.startsWith("[") && host.endsWith("]")) {
    const literal = parseIpLiteral(host);
    return literal ? host.slice(1, -1) : undefined;
  }
  if (parseIpLiteral(host)) return host;
  host = host.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host || host.length > 253 || !HOSTNAME_PATTERN.test(host)) return undefined;
  return host;
}

export async function admitEgressTarget(target: EgressTarget, deps: AdmissionDependencies): Promise<EgressAdmission> {
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) {
    return { allowed: false, target, reason: "invalid_port", rejected: [] };
  }
  const host = normalizeTargetHost(target.host);
  if (host === undefined) return { allowed: false, target, reason: "invalid_target", rejected: [] };
  const normalized = { host, port: target.port };
  const literal = parseIpLiteral(host);
  let candidates: readonly string[];
  if (literal) {
    candidates = [host];
  } else if (host === "localhost" || host.endsWith(".localhost")) {
    // RFC 6761: these names always mean the local host; refuse without asking DNS.
    return { allowed: false, target: normalized, reason: "non_public_address", rejected: [{ address: host, range: "loopback" }] };
  } else {
    const resolved = await resolveWithTimeout(host, deps);
    if (!resolved.ok) return { allowed: false, target: normalized, reason: resolved.reason, rejected: [] };
    candidates = resolved.addresses;
  }
  const addresses: AdmittedAddress[] = [];
  const rejected: RejectedAddress[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const parsed = parseIpLiteral(candidate);
    if (!parsed) {
      rejected.push({ address: String(candidate).slice(0, 64), range: "invalid" });
      continue;
    }
    const classification = classifyParsedAddress(parsed);
    const dial = classification.via === "ipv4-mapped" && classification.embeddedIpv4
      ? { address: classification.embeddedIpv4, family: 4 as const }
      : { address: formatIpAddress(parsed), family: parsed.family };
    if (seen.has(dial.address)) continue;
    seen.add(dial.address);
    const zoned = parsed.zone !== undefined;
    const allowed = !zoned
      && deps.isPublicAddress(classification.canonical)
      && (dial.address === classification.canonical || deps.isPublicAddress(dial.address));
    if (allowed) addresses.push(dial);
    else rejected.push({ address: classification.canonical, range: classification.range });
  }
  if (addresses.length === 0) {
    return { allowed: false, target: normalized, reason: candidates.length === 0 ? "dns_failed" : "non_public_address", rejected };
  }
  return { allowed: true, target: normalized, addresses, rejected };
}

async function resolveWithTimeout(
  host: string,
  deps: AdmissionDependencies,
): Promise<{ ok: true; addresses: readonly string[] } | { ok: false; reason: "dns_failed" | "dns_timeout" }> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  deps.signal.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      // Settle first: aborting may synchronously reject the resolver and win the race.
      resolve("timeout");
      controller.abort();
    }, deps.dnsTimeoutMs);
  });
  try {
    const outcome = await Promise.race([deps.resolver(host, { signal: controller.signal }), timeout]);
    if (outcome === "timeout") return { ok: false, reason: "dns_timeout" };
    if (!Array.isArray(outcome)) return { ok: false, reason: "dns_failed" };
    return { ok: true, addresses: outcome };
  } catch {
    return { ok: false, reason: "dns_failed" };
  } finally {
    if (timer) clearTimeout(timer);
    deps.signal.removeEventListener("abort", abort);
  }
}
