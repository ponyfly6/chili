import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { CHILI_EGRESS_PORT_POOL, chiliPoolPorts, type ChiliPortPool } from "@chili/tools";
import { isPublicAddress as defaultIsPublicAddress } from "./address-policy.js";
import {
  createDnsLookupSlots,
  systemResolver,
  type DestinationPolicy,
  type EgressAddressPredicate,
  type EgressResolver,
} from "./admission.js";
import {
  DEFAULT_EGRESS_PROXY_LIMITS,
  ProxyConnection,
  type ConnectionContext,
  type EgressConnectionRecord,
  type EgressProxyLimits,
} from "./connection.js";
import { directConnector, type EgressUpstreamConnector } from "./connector.js";
import {
  internetPolicy,
  lanPolicy,
  normalizeLanTarget,
  unionPolicy,
  type LanTarget,
  type NormalizedLanTarget,
} from "./destination-policy.js";
import { assertSafeSshTool, egressProxyEnv, normalizeNoProxy, type EgressProxyEnvironment, type SshProxyTool } from "./env.js";
import { cachedLocalNetworks, type LocalNetworkSource, type NetworkInterfaceTable } from "./local-networks.js";

/**
 * Host-managed egress proxy (design §5, §5.1): every proxied grant gets its own
 * loopback port, and the port is the grant's identity. One port speaks HTTP
 * CONNECT, absolute-URI HTTP forwarding, and SOCKS5 (sniffed from the first byte).
 *
 * The proxy only helps clients that honour the injected proxy settings. A program
 * that opens raw sockets stays offline under an internet or LAN grant because the
 * sandbox backend allows nothing but this port; that guarantee lives in the backends.
 */

export interface EgressProxyManagerOptions {
  resolver?: EgressResolver;
  /** Address policy; tests may widen it to treat a reserved test block as "public". */
  isPublicAddress?: EgressAddressPredicate;
  connect?: EgressUpstreamConnector;
  limits?: Partial<EgressProxyLimits>;
  /** Receives one record per client connection when it ends (no headers, paths, or bodies). */
  onConnection?: (record: EgressConnectionRecord) => void;
  /** SSH ProxyCommand tool; `null` disables SSH routing; omitted = detect on this machine. */
  sshTool?: SshProxyTool | null;
  /** Records kept per grant for `recentConnections()`. Default 100. */
  recentRecordLimit?: number;
  /** `os.networkInterfaces()`-shaped source of the host's own networks. Default: the real interfaces. */
  networkInterfaces?: () => NetworkInterfaceTable;
  /** How long one interface snapshot is reused. Default 2 s. */
  localNetworkCacheMs?: number;
  /**
   * Ports of currently active loopback grants. A proxy is never placed on one of
   * them, so a loopback grant can never double as a proxy grant.
   */
  avoidPorts?: () => Iterable<number>;
  /**
   * Publishes a proxy port to every Chili process (the cross-process Host-owned
   * port registry) from the moment it listens until it closes, so no Host grants
   * a command loopback access to another Host's lease. Returns the release.
   */
  registerPort?: (port: number) => () => void;
  /**
   * Ports a proxy may listen on. Session loopback (design §5, N4) opens every
   * loopback port except Chili's own, so proxies live in this fixed pool that
   * such commands can never reach, even for a proxy opened after they start.
   * Default `EGRESS_PROXY_PORT_POOL`; `null` keeps ephemeral ports (tests).
   */
  portPool?: EgressPortPool | null;
}

export type EgressPortPool = ChiliPortPool;

/** Loopback ports reserved for managed egress proxies (shared with the execution gate, reserved-ports.ts). */
export const EGRESS_PROXY_PORT_POOL: EgressPortPool = CHILI_EGRESS_PORT_POOL;

export function egressProxyPoolPorts(pool: EgressPortPool = EGRESS_PROXY_PORT_POOL): number[] {
  return chiliPoolPorts(pool);
}

interface OpenGrantBase {
  leaseId: string;
  /** Approved loopback targets that proxy-aware clients should reach directly (`NO_PROXY`). */
  noProxy?: readonly string[];
}

export type OpenEgressGrantRequest =
  /** Public internet; optional approved LAN targets share the same port (one env per command). */
  | (OpenGrantBase & { mode?: "internet"; lanTargets?: readonly LanTarget[] })
  /** Only the approved LAN `address:port` pairs. */
  | (OpenGrantBase & { mode: "lan"; targets: readonly LanTarget[] });

export interface EgressProxyGrant extends EgressProxyEnvironment {
  readonly leaseId: string;
  readonly mode: "internet" | "lan";
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly lanTargets: readonly NormalizedLanTarget[];
  readonly closed: boolean;
  activeConnections(): number;
  recentConnections(): readonly EgressConnectionRecord[];
  /** Refuses new connections; existing ones stay until `close` (lease reclaim step 1, design §5.2). */
  freeze(): void;
  /**
   * Freezes and disconnects every connection now, but keeps the port bound so no
   * other lease reuses it while the tree that knew it may still run. Used when a
   * reclaim times out; `close` still releases the port once the tree has ended.
   */
  sever(): void;
  /** Stops listening and disconnects every connection of this grant. Idempotent. */
  close(): Promise<void>;
}

export interface EgressProxyGrantInfo {
  leaseId: string;
  mode: "internet" | "lan";
  port: number;
  activeConnections: number;
}

export interface EgressProxyManager {
  openGrant(request: OpenEgressGrantRequest): Promise<EgressProxyGrant>;
  grants(): readonly EgressProxyGrantInfo[];
  /** Every port a proxy currently listens on (including grants still opening or closing). */
  reservedPorts(): ReadonlySet<number>;
  isHostOwnedPort(port: number): boolean;
  /** Closes every grant; later `openGrant` calls reject. */
  close(): Promise<void>;
}

export class EgressProxyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "EgressProxyError";
  }
}

const LISTEN_HOST = "127.0.0.1";
const SERVER_CLOSE_GRACE_MS = 2_000;
const MAX_PORT_ATTEMPTS = 16;

export function createEgressProxyManager(options: EgressProxyManagerOptions = {}): EgressProxyManager {
  const limits: EgressProxyLimits = { ...DEFAULT_EGRESS_PROXY_LIMITS, ...options.limits };
  validateLimits(limits);
  if (options.sshTool) assertSafeSshTool(options.sshTool);
  const resolver = options.resolver ?? systemResolver;
  const isPublicAddress = options.isPublicAddress ?? defaultIsPublicAddress;
  const connect = options.connect ?? directConnector;
  const recentLimit = Math.max(0, options.recentRecordLimit ?? 100);
  const localNetworks: LocalNetworkSource = cachedLocalNetworks(
    options.networkInterfaces ?? undefined,
    options.localNetworkCacheMs ?? 2_000,
  );
  const dnsSlots = createDnsLookupSlots(limits.maxConcurrentDnsLookups);
  const open = new Map<string, GrantRuntime>();
  const reservedLeases = new Set<string>();
  const listeningPorts = new Set<number>();
  const portReleases = new Map<number, () => void>();
  const unregister = (port: number): void => {
    const releasePort = portReleases.get(port);
    portReleases.delete(port);
    try { releasePort?.(); } catch { /* A stale registry entry is pruned once this process exits. */ }
  };
  let closed = false;

  class GrantRuntime implements EgressProxyGrant {
    readonly host = LISTEN_HOST;
    readonly env: EgressProxyEnvironment["env"];
    readonly ssh: EgressProxyEnvironment["ssh"];
    readonly grants: EgressProxyEnvironment["grants"];
    readonly #connections = new Set<ProxyConnection>();
    readonly #recent: EgressConnectionRecord[] = [];
    readonly #context: ConnectionContext;
    #nextConnectionId = 1;
    #closing: Promise<void> | undefined;
    #frozen = false;

    constructor(
      readonly leaseId: string,
      readonly mode: "internet" | "lan",
      readonly port: number,
      readonly lanTargets: readonly NormalizedLanTarget[],
      private readonly server: Server,
      policy: DestinationPolicy,
      environment: EgressProxyEnvironment,
    ) {
      this.env = environment.env;
      this.ssh = environment.ssh;
      this.grants = environment.grants;
      this.#context = {
        leaseId,
        limits,
        resolver,
        policy,
        dnsSlots,
        connect,
        frozen: () => this.#frozen || this.closed,
        onClosed: (record, connection) => {
          if (connection) this.#connections.delete(connection);
          this.#remember(record);
        },
      };
      server.on("connection", (socket: Socket) => this.#accept(socket));
    }

    get closed(): boolean {
      return this.#closing !== undefined;
    }

    activeConnections(): number {
      return this.#connections.size;
    }

    recentConnections(): readonly EgressConnectionRecord[] {
      return this.#recent.slice();
    }

    freeze(): void {
      this.#frozen = true;
    }

    sever(): void {
      this.#frozen = true;
      for (const connection of [...this.#connections]) connection.close("grant_closed");
    }

    close(): Promise<void> {
      this.#closing ??= this.#shutdown();
      return this.#closing;
    }

    async #shutdown(): Promise<void> {
      const stopped = closeServer(this.server);
      for (const connection of [...this.#connections]) connection.close("grant_closed");
      await stopped;
      listeningPorts.delete(this.port);
      unregister(this.port);
      open.delete(this.leaseId);
    }

    #accept(socket: Socket): void {
      const id = this.#nextConnectionId++;
      if (this.closed || this.#frozen) {
        socket.destroy();
        return;
      }
      if (this.#connections.size >= limits.maxConnectionsPerGrant) {
        ProxyConnection.reject(socket, id, this.#context);
        return;
      }
      socket.setNoDelay?.(true);
      this.#connections.add(new ProxyConnection(socket, id, this.#context));
    }

    #remember(record: EgressConnectionRecord): void {
      if (recentLimit > 0) {
        this.#recent.push(record);
        if (this.#recent.length > recentLimit) this.#recent.splice(0, this.#recent.length - recentLimit);
      }
      try {
        options.onConnection?.(record);
      } catch {
        // A diagnostics sink must never break the proxy.
      }
    }
  }

  /** Everything that can be checked without a socket, so a bad request never opens a listener. */
  function prepare(request: OpenEgressGrantRequest) {
    const leaseId = request?.leaseId;
    if (typeof leaseId !== "string" || !leaseId.trim()) throw new EgressProxyError("leaseId is required");
    if (closed) throw new EgressProxyError("egress proxy manager is closed");
    if (open.has(leaseId) || reservedLeases.has(leaseId)) throw new EgressProxyError(`lease ${leaseId} already has an egress proxy`);
    const mode = request.mode ?? "internet";
    if (mode !== "internet" && mode !== "lan") throw new EgressProxyError(`unknown egress grant mode ${String(mode).slice(0, 32)}`);
    let noProxy: string[];
    try {
      noProxy = normalizeNoProxy(request.noProxy);
    } catch (error) {
      throw new EgressProxyError(error instanceof Error ? error.message : "invalid noProxy", { cause: error });
    }
    const rawTargets = request.mode === "lan" ? request.targets : request.lanTargets ?? [];
    if (!Array.isArray(rawTargets)) throw new EgressProxyError("LAN targets must be an array");
    if (mode === "lan" && rawTargets.length === 0) throw new EgressProxyError("a LAN grant needs at least one approved target");
    const lanTargets: NormalizedLanTarget[] = [];
    for (const raw of rawTargets) {
      const result = normalizeLanTarget(raw, localNetworks);
      if (!result.ok) throw new EgressProxyError(result.message);
      if (!lanTargets.some((target) => target.address === result.target.address && target.port === result.target.port)) {
        lanTargets.push(result.target);
      }
    }
    const internet = internetPolicy({ isPublicAddress, localNetworks });
    const lan = lanPolicy({ targets: lanTargets, localNetworks });
    const policy = mode === "lan" ? lan : lanTargets.length ? unionPolicy(internet, lan) : internet;
    return { leaseId, mode, noProxy, lanTargets, policy } as const;
  }

  /** Listens on a fresh loopback port that is not an active loopback grant; the port is reserved while listening. */
  const pool = options.portPool === null ? undefined : options.portPool ?? EGRESS_PROXY_PORT_POOL;
  async function allocate(): Promise<{ server: Server; port: number }> {
    // Pool ports in random order (a busy one is skipped); without a pool, ephemeral ports.
    const candidates = pool ? shuffle(egressProxyPoolPorts(pool).filter((port) => !listeningPorts.has(port))) : [];
    const attempts = pool ? candidates.length : MAX_PORT_ATTEMPTS;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const server = createServer({ allowHalfOpen: true });
      server.on("error", () => {});
      let port: number;
      try { port = await listen(server, pool ? candidates[attempt]! : 0); }
      catch (error) {
        if (pool) continue;
        throw error;
      }
      listeningPorts.add(port);
      try { portReleases.set(port, options.registerPort?.(port) ?? (() => undefined)); }
      catch (error) {
        await release(server, port);
        throw new EgressProxyError("registerPort() failed", { cause: error });
      }
      let conflict: boolean;
      try {
        conflict = new Set(options.avoidPorts?.() ?? []).has(port);
      } catch (error) {
        await release(server, port);
        throw new EgressProxyError("avoidPorts() failed", { cause: error });
      }
      if (!conflict) return { server, port };
      await release(server, port);
    }
    throw new EgressProxyError(pool
      ? `could not allocate a proxy port in the egress pool ${pool.start}-${pool.start + pool.size - 1}`
      : "could not allocate a proxy port outside the active loopback grants");
  }

  async function release(server: Server, port: number): Promise<void> {
    await closeServer(server);
    listeningPorts.delete(port);
    unregister(port);
  }

  return {
    async openGrant(request) {
      const prepared = prepare(request);
      reservedLeases.add(prepared.leaseId);
      try {
        const { server, port } = await allocate();
        try {
          if (closed) throw new EgressProxyError("egress proxy manager is closed");
          const environment = egressProxyEnv(port, {
            noProxy: prepared.noProxy,
            ...(options.sshTool !== undefined ? { sshTool: options.sshTool } : {}),
            scope: { internet: prepared.mode === "internet", lanTargets: prepared.lanTargets.map((target) => target.label) },
          });
          const grant = new GrantRuntime(prepared.leaseId, prepared.mode, port, prepared.lanTargets, server, prepared.policy, environment);
          open.set(prepared.leaseId, grant);
          return grant;
        } catch (error) {
          await release(server, port);
          throw error instanceof EgressProxyError ? error : new EgressProxyError("failed to open egress grant", { cause: error });
        }
      } finally {
        reservedLeases.delete(prepared.leaseId);
      }
    },
    grants() {
      return [...open.values()].map((grant) => ({
        leaseId: grant.leaseId,
        mode: grant.mode,
        port: grant.port,
        activeConnections: grant.activeConnections(),
      }));
    },
    reservedPorts() {
      return new Set(listeningPorts);
    },
    isHostOwnedPort(port) {
      return listeningPorts.has(port);
    },
    async close() {
      closed = true;
      await Promise.all([...open.values()].map((grant) => grant.close()));
    },
  };
}

function shuffle<T>(items: T[]): T[] {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [items[index], items[other]] = [items[other]!, items[index]!];
  }
  return items;
}

function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(new EgressProxyError("failed to listen on loopback", { cause: error }));
    server.once("error", onError);
    server.listen({ host: LISTEN_HOST, port, exclusive: true }, () => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, SERVER_CLOSE_GRACE_MS);
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function validateLimits(limits: EgressProxyLimits): void {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError(`egress proxy limit ${name} must be a positive number`);
  }
}
