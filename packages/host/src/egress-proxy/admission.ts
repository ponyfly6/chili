import { lookup } from "node:dns/promises";
import {
  classifyParsedAddress,
  formatIpAddress,
  parseIpLiteral,
  type AddressClassification,
  type AddressRange,
} from "./address-policy.js";

/**
 * Per-connection admission: resolve once, keep only the answers the grant's
 * destination policy allows, and hand the dialer IP literals so a second DNS
 * answer can never change where the bytes go (DNS rebinding, design §5.1).
 */

/** Resolves a host name to IP literals. Must not be called for IP literals. */
export type EgressResolver = (hostname: string, options: { signal: AbortSignal }) => Promise<readonly string[]>;

/** Decides whether a canonical IP literal is public. Defaults to `isPublicAddress`. */
export type EgressAddressPredicate = (address: string) => boolean;

export type EgressDenyReason =
  | "invalid_target"
  | "invalid_port"
  | "non_public_address"
  | "not_approved_target"
  | "dns_failed"
  | "dns_timeout"
  | "dns_overloaded";

export interface EgressTarget {
  /** Normalized host name or IP literal; for refused input, a sanitized display form. */
  host: string;
  port: number;
}

export interface AdmittedAddress {
  /** Literal to dial; IPv4-mapped IPv6 is dialed as plain IPv4, scoped IPv6 keeps `%zone`. */
  address: string;
  family: 4 | 6;
}

export type RejectedRange = AddressRange | "invalid" | "local-network" | "own-address" | "not-approved";

export interface RejectedAddress {
  address: string;
  range: RejectedRange;
}

/** One resolved or literal destination, as a policy sees it. */
export interface AdmissionCandidate {
  classification: AddressClassification;
  zone?: string;
  dial: AdmittedAddress;
  port: number;
}

/** What one grant may reach. */
export interface DestinationPolicy {
  readonly kind: "internet" | "lan" | "internet+lan";
  /** Reason reported when every candidate is refused. */
  readonly refusal: EgressDenyReason;
  /** `undefined` when the candidate may be dialed, otherwise why not. */
  judge(candidate: AdmissionCandidate): RejectedRange | undefined;
}

/** Global budget of DNS lookups in flight; a slot is freed only when the lookup itself settles. */
export interface DnsLookupSlots {
  tryAcquire(): boolean;
  release(): void;
  inFlight(): number;
}

export function createDnsLookupSlots(max: number): DnsLookupSlots {
  let inFlight = 0;
  return {
    tryAcquire() {
      if (inFlight >= max) return false;
      inFlight += 1;
      return true;
    },
    release() {
      inFlight = Math.max(0, inFlight - 1);
    },
    inFlight: () => inFlight,
  };
}

export type EgressAdmission =
  | { allowed: true; target: EgressTarget; addresses: readonly AdmittedAddress[]; rejected: readonly RejectedAddress[] }
  | { allowed: false; target: EgressTarget; reason: EgressDenyReason; rejected: readonly RejectedAddress[] };

export interface AdmissionDependencies {
  resolver: EgressResolver;
  policy: DestinationPolicy;
  dnsTimeoutMs: number;
  dnsSlots: DnsLookupSlots;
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

/**
 * Display form of a client-supplied host for diagnostics. A value that looks
 * like a URL keeps only its host part (no scheme, userinfo, path, query or
 * fragment); the rest is reduced to printable ASCII and bounded.
 */
export function sanitizeTargetHost(raw: string): string {
  let host = raw;
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(host);
  if (scheme) host = host.slice(scheme[0].length);
  const cut = host.search(/[/?#]/);
  if (cut >= 0) host = host.slice(0, cut);
  const at = host.lastIndexOf("@");
  if (at >= 0) host = host.slice(at + 1);
  return host.replace(/[^\x21-\x7e]/g, "?").slice(0, 255);
}

/** Builds the policy view of one IP literal; undefined when the text is not an IP. */
export function admissionCandidate(text: string, port: number): AdmissionCandidate | undefined {
  const parsed = parseIpLiteral(text);
  if (!parsed) return undefined;
  const classification = classifyParsedAddress(parsed);
  const dial: AdmittedAddress = classification.via === "ipv4-mapped" && classification.embeddedIpv4
    ? { address: classification.embeddedIpv4, family: 4 }
    : { address: `${formatIpAddress(parsed)}${parsed.zone !== undefined ? `%${parsed.zone}` : ""}`, family: parsed.family };
  return parsed.zone !== undefined ? { classification, zone: parsed.zone, dial, port } : { classification, dial, port };
}

export async function admitEgressTarget(target: EgressTarget, deps: AdmissionDependencies): Promise<EgressAdmission> {
  const host = normalizeTargetHost(target.host);
  const shown = { host: host ?? sanitizeTargetHost(target.host), port: target.port };
  if (host === undefined) return { allowed: false, target: shown, reason: "invalid_target", rejected: [] };
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) {
    return { allowed: false, target: shown, reason: "invalid_port", rejected: [] };
  }
  const normalized = { host, port: target.port };
  let answers: readonly string[];
  if (parseIpLiteral(host)) {
    answers = [host];
  } else if (host === "localhost" || host.endsWith(".localhost")) {
    // RFC 6761: these names always mean the local host; refuse without asking DNS.
    return { allowed: false, target: normalized, reason: deps.policy.refusal, rejected: [{ address: host, range: "loopback" }] };
  } else {
    const resolved = await resolveWithTimeout(host, deps);
    if (!resolved.ok) return { allowed: false, target: normalized, reason: resolved.reason, rejected: [] };
    answers = resolved.addresses;
  }
  const addresses: AdmittedAddress[] = [];
  const rejected: RejectedAddress[] = [];
  const seen = new Set<string>();
  for (const answer of answers) {
    const candidate = admissionCandidate(String(answer), target.port);
    if (!candidate) {
      rejected.push({ address: sanitizeTargetHost(String(answer)).slice(0, 64), range: "invalid" });
      continue;
    }
    if (seen.has(candidate.dial.address)) continue;
    seen.add(candidate.dial.address);
    const refusal = deps.policy.judge(candidate);
    if (refusal === undefined) addresses.push(candidate.dial);
    else rejected.push({ address: candidate.dial.address, range: refusal });
  }
  if (addresses.length === 0) {
    return { allowed: false, target: normalized, reason: answers.length === 0 ? "dns_failed" : deps.policy.refusal, rejected };
  }
  return { allowed: true, target: normalized, addresses, rejected };
}

async function resolveWithTimeout(
  host: string,
  deps: AdmissionDependencies,
): Promise<{ ok: true; addresses: readonly string[] } | { ok: false; reason: "dns_failed" | "dns_timeout" | "dns_overloaded" }> {
  if (!deps.dnsSlots.tryAcquire()) return { ok: false, reason: "dns_overloaded" };
  const controller = new AbortController();
  const abort = () => controller.abort();
  deps.signal.addEventListener("abort", abort, { once: true });
  let lookupPromise: Promise<readonly string[]>;
  try {
    lookupPromise = Promise.resolve(deps.resolver(host, { signal: controller.signal }));
  } catch (error) {
    lookupPromise = Promise.reject(error);
  }
  // The slot belongs to the lookup, not to this connection: a timed-out lookup
  // that is still running (getaddrinfo cannot be cancelled) keeps its slot.
  lookupPromise.then(() => deps.dnsSlots.release(), () => deps.dnsSlots.release());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      // Settle first: aborting may synchronously reject the resolver and win the race.
      resolve("timeout");
      controller.abort();
    }, deps.dnsTimeoutMs);
  });
  try {
    const outcome = await Promise.race([lookupPromise, timeout]);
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
