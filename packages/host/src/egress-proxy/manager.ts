import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { isPublicAddress as defaultIsPublicAddress } from "./address-policy.js";
import { systemResolver, type EgressAddressPredicate, type EgressResolver } from "./admission.js";
import {
  DEFAULT_EGRESS_PROXY_LIMITS,
  ProxyConnection,
  type ConnectionContext,
  type EgressConnectionRecord,
  type EgressProxyLimits,
} from "./connection.js";
import { directConnector, type EgressUpstreamConnector } from "./connector.js";
import { egressProxyEnv, type EgressProxyEnvironment, type SshProxyTool } from "./env.js";

/**
 * Host-managed egress proxy (design §5.1): every public-internet grant gets its
 * own loopback port, and the port is the grant's identity. One port speaks
 * HTTP CONNECT, absolute-URI HTTP forwarding, and SOCKS5 (sniffed from the first byte).
 *
 * The proxy only helps clients that honour the injected proxy settings. A program
 * that opens raw sockets stays offline under an internet grant because the sandbox
 * backend allows nothing but this port; that guarantee lives in the backends.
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
}

export interface OpenEgressGrantRequest {
  leaseId: string;
  /** Approved loopback/LAN targets that proxy-aware clients should reach directly (`NO_PROXY`). */
  noProxy?: readonly string[];
}

export interface EgressProxyGrant extends EgressProxyEnvironment {
  readonly leaseId: string;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly closed: boolean;
  activeConnections(): number;
  recentConnections(): readonly EgressConnectionRecord[];
  /** Stops listening and disconnects every connection of this grant. Idempotent. */
  close(): Promise<void>;
}

export interface EgressProxyGrantInfo {
  leaseId: string;
  port: number;
  activeConnections: number;
}

export interface EgressProxyManager {
  openGrant(request: OpenEgressGrantRequest): Promise<EgressProxyGrant>;
  grants(): readonly EgressProxyGrantInfo[];
  /** Closes every grant; later `openGrant` calls reject. */
  close(): Promise<void>;
}

export class EgressProxyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressProxyError";
  }
}

const LISTEN_HOST = "127.0.0.1";
const SERVER_CLOSE_GRACE_MS = 2_000;

export function createEgressProxyManager(options: EgressProxyManagerOptions = {}): EgressProxyManager {
  const limits: EgressProxyLimits = { ...DEFAULT_EGRESS_PROXY_LIMITS, ...options.limits };
  validateLimits(limits);
  const resolver = options.resolver ?? systemResolver;
  const isPublicAddress = options.isPublicAddress ?? defaultIsPublicAddress;
  const connect = options.connect ?? directConnector;
  const recentLimit = Math.max(0, options.recentRecordLimit ?? 100);
  const open = new Map<string, GrantRuntime>();
  const reserved = new Set<string>();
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

    constructor(readonly leaseId: string, readonly port: number, private readonly server: Server, environment: EgressProxyEnvironment) {
      this.env = environment.env;
      this.ssh = environment.ssh;
      this.grants = environment.grants;
      this.#context = {
        leaseId,
        limits,
        resolver,
        isPublicAddress,
        connect,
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

    close(): Promise<void> {
      this.#closing ??= this.#shutdown();
      return this.#closing;
    }

    async #shutdown(): Promise<void> {
      const stopped = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SERVER_CLOSE_GRACE_MS);
        this.server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      for (const connection of [...this.#connections]) connection.close("grant_closed");
      await stopped;
      open.delete(this.leaseId);
    }

    #accept(socket: Socket): void {
      const id = this.#nextConnectionId++;
      if (this.closed) {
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

  return {
    async openGrant(request) {
      const leaseId = request.leaseId;
      if (typeof leaseId !== "string" || !leaseId.trim()) throw new EgressProxyError("leaseId is required");
      if (closed) throw new EgressProxyError("egress proxy manager is closed");
      if (open.has(leaseId) || reserved.has(leaseId)) throw new EgressProxyError(`lease ${leaseId} already has an egress proxy`);
      reserved.add(leaseId);
      try {
        const server = createServer({ allowHalfOpen: true });
        server.on("error", () => {});
        const port = await listen(server);
        if (closed) {
          server.close();
          throw new EgressProxyError("egress proxy manager is closed");
        }
        const environment = egressProxyEnv(port, {
          ...(request.noProxy ? { noProxy: request.noProxy } : {}),
          ...(options.sshTool !== undefined ? { sshTool: options.sshTool } : {}),
        });
        const grant = new GrantRuntime(leaseId, port, server, environment);
        open.set(leaseId, grant);
        return grant;
      } finally {
        reserved.delete(leaseId);
      }
    },
    grants() {
      return [...open.values()].map((grant) => ({ leaseId: grant.leaseId, port: grant.port, activeConnections: grant.activeConnections() }));
    },
    async close() {
      closed = true;
      await Promise.all([...open.values()].map((grant) => grant.close()));
    },
  };
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen({ host: LISTEN_HOST, port: 0, exclusive: true }, () => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function validateLimits(limits: EgressProxyLimits): void {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError(`egress proxy limit ${name} must be a positive number`);
  }
}
