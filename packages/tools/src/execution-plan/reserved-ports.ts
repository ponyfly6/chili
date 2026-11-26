/**
 * Loopback ports that belong to Chili whether or not anything listens on them
 * right now (design §5, N4). Session loopback opens every other loopback port,
 * so Chili's own listeners live in fixed pools such commands can never reach,
 * even when a listener starts after the command did. A loopback increment, an
 * MCP declaration or a session loopback launch never opens a reserved port.
 */
export interface ChiliPortPool { readonly start: number; readonly size: number }

/** `chili serve` listens here unless told otherwise; the TUI connects here by default. */
export const CHILI_DEFAULT_RUNTIME_PORT = 4777;

/** Runtime HTTP and control servers that do not name a port (desktop sidecar, embedded servers). */
export const CHILI_CONTROL_PORT_POOL: ChiliPortPool = Object.freeze({ start: 47_500, size: 100 });

/** Managed egress proxies (design §5.1). */
export const CHILI_EGRESS_PORT_POOL: ChiliPortPool = Object.freeze({ start: 47_600, size: 128 });

export function chiliPoolPorts(pool: ChiliPortPool): number[] {
  return Array.from({ length: pool.size }, (_, index) => pool.start + index);
}

export function inChiliPool(pool: ChiliPortPool, port: number): boolean {
  return Number.isInteger(port) && port >= pool.start && port < pool.start + pool.size;
}

export type ChiliReservedPortKind = "runtime" | "control" | "egress";

/** Which reserved range a port is in, or `undefined` for an ordinary port. */
export function chiliReservedPortKind(port: number): ChiliReservedPortKind | undefined {
  if (port === CHILI_DEFAULT_RUNTIME_PORT) return "runtime";
  if (inChiliPool(CHILI_CONTROL_PORT_POOL, port)) return "control";
  if (inChiliPool(CHILI_EGRESS_PORT_POOL, port)) return "egress";
  return undefined;
}

/** Every reserved port: the default runtime port and both pools. */
export function chiliReservedPorts(): number[] {
  return [CHILI_DEFAULT_RUNTIME_PORT, ...chiliPoolPorts(CHILI_CONTROL_PORT_POOL), ...chiliPoolPorts(CHILI_EGRESS_PORT_POOL)];
}

const range = (pool: ChiliPortPool) => `${pool.start}–${pool.start + pool.size - 1}`;

/** Human-readable reserved ranges, for refusals and warnings. */
export const CHILI_RESERVED_PORTS_TEXT = `${CHILI_DEFAULT_RUNTIME_PORT}, control ${range(CHILI_CONTROL_PORT_POOL)}, egress proxies ${range(CHILI_EGRESS_PORT_POOL)}`;

/** Why a loopback target cannot be granted, or `undefined`. `listening` are Host-owned ports outside the pools. */
export function chiliOwnedPortRefusal(port: number, listening?: ReadonlySet<number> | Iterable<number>): string | undefined {
  const kind = chiliReservedPortKind(port);
  if (kind) {
    return `localhost:${port} is reserved for Chili itself (${kind === "runtime" ? "the default runtime server" : kind === "control" ? "the control port pool" : "the egress proxy pool"}; reserved: ${CHILI_RESERVED_PORTS_TEXT}); it cannot be granted, whether or not anything listens on it now.`;
  }
  const owned = listening instanceof Set ? listening : new Set(listening ?? []);
  if (owned.has(port)) return `localhost:${port} belongs to Chili itself (a runtime, control or proxy listener); commands cannot be granted access to it.`;
  return undefined;
}
