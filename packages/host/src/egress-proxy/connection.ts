import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  admitEgressTarget,
  type EgressAddressPredicate,
  type EgressDenyReason,
  type EgressResolver,
  type EgressTarget,
  type RejectedAddress,
} from "./admission.js";
import { EgressConnectError, type EgressConnectFailure, type EgressUpstreamConnector } from "./connector.js";
import {
  buildForwardRequestHead,
  connectEstablishedResponse,
  findHeadEnd,
  parseProxyRequestHead,
  proxyErrorResponse,
  ResponseHeadRewriter,
  type ParsedProxyRequest,
} from "./http-proxy.js";
import {
  parseSocks5Greeting,
  parseSocks5Request,
  Socks5Command,
  Socks5Reply,
  socks5MethodSelection,
  socks5Reply,
  SOCKS5_VERSION,
  type Socks5ReplyCode,
} from "./socks5.js";

export interface EgressProxyLimits {
  /** Client connections (any phase) one grant may hold at once; extra connections are closed on accept. */
  maxConnectionsPerGrant: number;
  /** Time a client has to deliver a complete proxy request after connecting. */
  handshakeTimeoutMs: number;
  dnsTimeoutMs: number;
  /** Per upstream address attempt. */
  connectTimeoutMs: number;
  /** An established tunnel with no bytes in either direction for this long is closed. */
  idleTimeoutMs: number;
  /** Largest HTTP request/response head the proxy will buffer. */
  maxHeaderBytes: number;
  /** Resolved public addresses tried per connection. */
  maxConnectAttempts: number;
}

export const DEFAULT_EGRESS_PROXY_LIMITS: EgressProxyLimits = Object.freeze({
  maxConnectionsPerGrant: 128,
  handshakeTimeoutMs: 10_000,
  dnsTimeoutMs: 5_000,
  connectTimeoutMs: 10_000,
  idleTimeoutMs: 300_000,
  maxHeaderBytes: 32 * 1024,
  maxConnectAttempts: 4,
});

export type EgressProtocol = "http-connect" | "http-forward" | "socks5" | "unknown";

export type EgressRefusal =
  | EgressDenyReason
  | "connection_limit"
  | "bad_request"
  | "header_too_large"
  | "unsupported_protocol"
  | "unsupported_command"
  | "unsupported_address_type"
  | "auth_required";

export type EgressFailure =
  | "dns_failed"
  | "dns_timeout"
  | EgressConnectFailure
  | "handshake_timeout"
  | "client_closed"
  | "grant_closed";

export type EgressCloseReason = "client_closed" | "upstream_closed" | "idle_timeout" | "grant_closed" | "error";

/**
 * One diagnostic record per client connection, emitted when it ends.
 * Carries only the destination authority, never paths, queries, headers, or bodies.
 */
export interface EgressConnectionRecord {
  leaseId: string;
  connectionId: number;
  protocol: EgressProtocol;
  /** Requested host and port (domain or IP literal). */
  target?: EgressTarget;
  /** The IP that was actually dialed. */
  address?: string;
  /** `allowed`: tunnel established; `denied`: policy refused; `failed`: DNS/upstream/handshake failure. */
  decision: "allowed" | "denied" | "failed";
  reason?: EgressRefusal | EgressFailure;
  /** How an allowed tunnel ended. */
  closeReason?: EgressCloseReason;
  rejectedAddresses?: readonly RejectedAddress[];
  bytesToUpstream: number;
  bytesFromUpstream: number;
  startedAt: string;
  durationMs: number;
}

export interface ConnectionContext {
  leaseId: string;
  limits: EgressProxyLimits;
  resolver: EgressResolver;
  isPublicAddress: EgressAddressPredicate;
  connect: EgressUpstreamConnector;
  /** Called exactly once per client connection, when it is gone. */
  onClosed(record: EgressConnectionRecord, connection?: ProxyConnection): void;
}

type Phase = "sniff" | "http" | "socks-greeting" | "socks-request" | "dialing" | "tunnel" | "closing" | "closed";

const SOCKS4_VERSION = 0x04;
const DENIAL_FLUSH_MS = 1_000;

const HTTP_STATUS: Record<EgressRefusal | EgressFailure, number> = {
  invalid_target: 400,
  invalid_port: 400,
  non_public_address: 403,
  dns_failed: 502,
  dns_timeout: 504,
  connection_limit: 503,
  bad_request: 400,
  header_too_large: 431,
  unsupported_protocol: 400,
  unsupported_command: 405,
  unsupported_address_type: 400,
  auth_required: 400,
  connect_refused: 502,
  connect_timeout: 504,
  connect_unreachable: 502,
  connect_failed: 502,
  handshake_timeout: 408,
  client_closed: 400,
  grant_closed: 503,
};

const SOCKS_REPLY: Partial<Record<EgressRefusal | EgressFailure, Socks5ReplyCode>> = {
  invalid_target: Socks5Reply.hostUnreachable,
  invalid_port: Socks5Reply.notAllowedByRuleset,
  non_public_address: Socks5Reply.notAllowedByRuleset,
  dns_failed: Socks5Reply.hostUnreachable,
  dns_timeout: Socks5Reply.hostUnreachable,
  connect_refused: Socks5Reply.connectionRefused,
  connect_timeout: Socks5Reply.ttlExpired,
  connect_unreachable: Socks5Reply.networkUnreachable,
  unsupported_command: Socks5Reply.commandNotSupported,
  unsupported_address_type: Socks5Reply.addressTypeNotSupported,
};

const MESSAGES: Partial<Record<EgressRefusal | EgressFailure, string>> = {
  non_public_address:
    "the destination is not a public internet address (loopback, private, link-local, CGNAT, multicast, or reserved). "
    + "The internet grant only reaches public addresses; local services and LAN targets need their own approval.",
  dns_failed: "the destination host name could not be resolved",
  dns_timeout: "resolving the destination host name timed out",
  connection_limit: "too many concurrent connections for this grant",
  header_too_large: "request head too large",
  connect_refused: "the destination refused the connection",
  connect_timeout: "connecting to the destination timed out",
  connect_unreachable: "the destination network is unreachable",
  connect_failed: "connecting to the destination failed",
  handshake_timeout: "the proxy request was not completed in time",
  grant_closed: "the internet grant has ended",
};

/** One accepted client socket: protocol sniffing, admission, dialing, and the byte tunnel. */
export class ProxyConnection {
  readonly #client: Socket;
  readonly #context: ConnectionContext;
  readonly #controller = new AbortController();
  readonly #started = Date.now();
  readonly #record: EgressConnectionRecord;
  #phase: Phase = "sniff";
  #buffer: Buffer = Buffer.alloc(0);
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #upstream: Duplex | undefined;
  #upstreamEnded = false;
  #rewriter: ResponseHeadRewriter | undefined;
  #handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #lastActivity = 0;

  constructor(client: Socket, connectionId: number, context: ConnectionContext) {
    this.#client = client;
    this.#context = context;
    this.#record = {
      leaseId: context.leaseId,
      connectionId,
      protocol: "unknown",
      decision: "failed",
      bytesToUpstream: 0,
      bytesFromUpstream: 0,
      startedAt: new Date(this.#started).toISOString(),
      durationMs: 0,
    };
    client.on("data", (chunk: Buffer) => this.#onClientData(chunk));
    client.on("end", () => this.#onClientEnd());
    client.on("drain", () => this.#upstream?.resume());
    client.on("error", () => this.close(this.#phase === "tunnel" ? "error" : "client_closed"));
    client.on("close", () => this.close("client_closed"));
    this.#handshakeTimer = unref(setTimeout(() => this.#onHandshakeTimeout(), context.limits.handshakeTimeoutMs));
  }

  /** Refuses a connection over the grant's concurrency limit without reading from it. */
  static reject(client: Socket, connectionId: number, context: ConnectionContext): void {
    client.on("error", () => {});
    client.destroy();
    context.onClosed({
      leaseId: context.leaseId,
      connectionId,
      protocol: "unknown",
      decision: "denied",
      reason: "connection_limit",
      bytesToUpstream: 0,
      bytesFromUpstream: 0,
      startedAt: new Date().toISOString(),
      durationMs: 0,
    });
  }

  get established(): boolean {
    return this.#phase === "tunnel";
  }

  /** Tears down both sides immediately. Idempotent. */
  close(reason: EgressCloseReason | "grant_closed" | "client_closed"): void {
    if (this.#phase === "closed") return;
    const wasTunnel = this.#phase === "tunnel";
    const wasClosing = this.#phase === "closing";
    this.#phase = "closed";
    this.#clearTimers();
    this.#controller.abort();
    this.#client.destroy();
    this.#upstream?.destroy();
    if (wasTunnel) {
      this.#record.closeReason ??= reason;
    } else if (!wasClosing) {
      this.#record.decision = "failed";
      this.#record.reason = reason === "grant_closed" ? "grant_closed" : "client_closed";
    }
    this.#record.durationMs = Date.now() - this.#started;
    this.#context.onClosed({ ...this.#record }, this);
  }

  #onClientData(chunk: Buffer): void {
    switch (this.#phase) {
      case "tunnel":
        this.#record.bytesToUpstream += chunk.length;
        this.#lastActivity = Date.now();
        if (this.#upstream && !this.#upstream.write(chunk)) this.#client.pause();
        return;
      case "dialing":
        this.#pending.push(chunk);
        this.#pendingBytes += chunk.length;
        if (this.#pendingBytes > this.#context.limits.maxHeaderBytes) this.#refuse("bad_request", "too much data before the tunnel opened");
        return;
      case "closing":
      case "closed":
        return;
      default:
        this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
        this.#advanceHandshake();
    }
  }

  #onClientEnd(): void {
    if (this.#phase === "tunnel") {
      // Forward the FIN; under Node the socket stays half-open, under Bun it closes right after.
      this.#upstream?.end();
      return;
    }
    if (this.#phase !== "closing") this.close("client_closed");
  }

  #advanceHandshake(): void {
    for (;;) {
      switch (this.#phase) {
        case "sniff": {
          const first = this.#buffer[0];
          if (first === undefined) return;
          if (first === SOCKS5_VERSION) {
            this.#record.protocol = "socks5";
            this.#phase = "socks-greeting";
          } else if (first === SOCKS4_VERSION) {
            // SOCKS4 reply "request rejected or failed".
            this.#refuseRaw("unsupported_protocol", Buffer.from([0x00, 0x5b, 0, 0, 0, 0, 0, 0]));
            return;
          } else {
            this.#phase = "http";
          }
          continue;
        }
        case "socks-greeting": {
          const greeting = parseSocks5Greeting(this.#buffer);
          if (greeting.kind === "incomplete") return this.#checkHandshakeSize();
          if (greeting.kind === "invalid") return this.#refuseRaw("bad_request");
          if (!greeting.noAuthOffered) return this.#refuseRaw("auth_required", socks5MethodSelection(false));
          this.#client.write(socks5MethodSelection(true));
          this.#buffer = this.#buffer.subarray(greeting.consumed);
          this.#phase = "socks-request";
          continue;
        }
        case "socks-request": {
          const request = parseSocks5Request(this.#buffer);
          if (request.kind === "incomplete") return this.#checkHandshakeSize();
          if (request.kind === "invalid") {
            const reason = request.reply === Socks5Reply.addressTypeNotSupported ? "unsupported_address_type" : "bad_request";
            return this.#refuseRaw(reason, socks5Reply(request.reply));
          }
          this.#record.target = { host: displayHost(request.target.host), port: request.target.port };
          if (request.command !== Socks5Command.connect) {
            return this.#refuseRaw("unsupported_command", socks5Reply(Socks5Reply.commandNotSupported));
          }
          const rest = this.#buffer.subarray(request.consumed);
          this.#startDial(request.target, rest, undefined);
          return;
        }
        case "http": {
          const end = findHeadEnd(this.#buffer);
          if (end < 0) return this.#checkHandshakeSize();
          if (end > this.#context.limits.maxHeaderBytes) return this.#refuse("header_too_large");
          const parsed = parseProxyRequestHead(this.#buffer.subarray(0, end));
          const rest = this.#buffer.subarray(end);
          if ("status" in parsed) {
            this.#record.protocol = "http-forward";
            const reason: EgressRefusal = parsed.status === 431 ? "header_too_large" : parsed.status === 405 ? "unsupported_command" : "bad_request";
            return this.#refuseRaw(reason, proxyErrorResponse(parsed.status, reason, parsed.message));
          }
          this.#record.protocol = parsed.kind === "connect" ? "http-connect" : "http-forward";
          this.#record.target = parsed.target;
          this.#startDial(parsed.target, rest, parsed);
          return;
        }
        default:
          return;
      }
    }
  }

  #checkHandshakeSize(): void {
    if (this.#buffer.length <= this.#context.limits.maxHeaderBytes) return;
    if (this.#phase === "http") this.#refuse("header_too_large");
    else this.#refuseRaw("bad_request");
  }

  #startDial(target: EgressTarget, rest: Buffer, http: ParsedProxyRequest | undefined): void {
    this.#dial(target, rest, http).catch(() => {
      if (this.#phase === "dialing") this.#fail("connect_failed");
      else if (this.#phase === "tunnel") this.close("error");
    });
  }

  async #dial(target: EgressTarget, rest: Buffer, http: ParsedProxyRequest | undefined): Promise<void> {
    this.#clearHandshakeTimer();
    this.#phase = "dialing";
    this.#client.pause();
    this.#buffer = Buffer.alloc(0);
    if (rest.length) {
      this.#pending.push(rest);
      this.#pendingBytes += rest.length;
    }
    const { limits } = this.#context;
    const admission = await admitEgressTarget(target, {
      resolver: this.#context.resolver,
      isPublicAddress: this.#context.isPublicAddress,
      dnsTimeoutMs: limits.dnsTimeoutMs,
      signal: this.#controller.signal,
    });
    if (this.#phase !== "dialing") return;
    if (admission.allowed || admission.reason !== "invalid_target") this.#record.target = admission.target;
    if (admission.rejected.length) this.#record.rejectedAddresses = admission.rejected.slice(0, 16);
    if (!admission.allowed) {
      return admission.reason === "dns_failed" || admission.reason === "dns_timeout"
        ? this.#fail(admission.reason)
        : this.#refuse(admission.reason);
    }
    let upstream: Duplex | undefined;
    let failure: EgressConnectFailure = "connect_failed";
    for (const candidate of admission.addresses.slice(0, limits.maxConnectAttempts)) {
      try {
        upstream = await this.#context.connect({
          address: candidate.address,
          family: candidate.family,
          port: admission.target.port,
          host: admission.target.host,
          timeoutMs: limits.connectTimeoutMs,
          signal: this.#controller.signal,
        });
        this.#record.address = candidate.address;
        break;
      } catch (error) {
        failure = error instanceof EgressConnectError ? error.failure : "connect_failed";
        if (this.#phase !== "dialing") return;
      }
    }
    if (this.#phase !== "dialing") {
      upstream?.destroy();
      return;
    }
    if (!upstream) return this.#fail(failure);
    this.#open(upstream, http);
  }

  #open(upstream: Duplex, http: ParsedProxyRequest | undefined): void {
    this.#upstream = upstream;
    this.#record.decision = "allowed";
    upstream.on("data", (chunk: Buffer) => {
      this.#record.bytesFromUpstream += chunk.length;
      this.#lastActivity = Date.now();
      const out = this.#rewriter ? this.#rewriter.push(chunk) : chunk;
      if (out.length && !this.#client.write(out)) upstream.pause();
    });
    upstream.on("drain", () => this.#client.resume());
    upstream.on("end", () => {
      this.#upstreamEnded = true;
      if (this.#phase === "tunnel") this.#client.end();
    });
    upstream.on("error", () => this.close("error"));
    upstream.on("close", () => {
      // After an orderly FIN the client may still be draining buffered bytes; its own
      // close (or the idle timer) finishes the connection. Anything else tears down now.
      if (this.#upstreamEnded && this.#phase === "tunnel" && !this.#client.destroyed) {
        this.#record.closeReason = "upstream_closed";
        return;
      }
      this.close("upstream_closed");
    });
    if (http?.kind === "connect") {
      this.#client.write(connectEstablishedResponse());
    } else if (http?.kind === "forward") {
      this.#rewriter = new ResponseHeadRewriter(this.#context.limits.maxHeaderBytes);
      this.#writeUpstream(buildForwardRequestHead(http));
    } else {
      this.#client.write(socks5Reply(Socks5Reply.succeeded));
    }
    for (const chunk of this.#pending) this.#writeUpstream(chunk);
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#phase = "tunnel";
    this.#lastActivity = Date.now();
    this.#armIdleTimer(this.#context.limits.idleTimeoutMs);
    this.#client.resume();
  }

  #writeUpstream(chunk: Buffer): void {
    this.#record.bytesToUpstream += chunk.length;
    if (this.#upstream && !this.#upstream.write(chunk)) this.#client.pause();
  }

  #armIdleTimer(delay: number): void {
    this.#idleTimer = unref(setTimeout(() => {
      if (this.#phase !== "tunnel") return;
      const idle = Date.now() - this.#lastActivity;
      const limit = this.#context.limits.idleTimeoutMs;
      if (idle >= limit) this.close("idle_timeout");
      else this.#armIdleTimer(limit - idle);
    }, delay));
  }

  #onHandshakeTimeout(): void {
    if (this.#phase === "sniff" && this.#buffer.length === 0) return this.#refuseRaw("handshake_timeout", undefined, "failed");
    if (this.#phase === "http") return this.#refuse("handshake_timeout", undefined, "failed");
    if (this.#phase === "socks-greeting" || this.#phase === "socks-request" || this.#phase === "sniff") {
      return this.#refuseRaw("handshake_timeout", undefined, "failed");
    }
  }

  #fail(reason: EgressFailure): void {
    this.#refuse(reason, undefined, "failed");
  }

  /** Answers in the client's protocol, then closes. */
  #refuse(reason: EgressRefusal | EgressFailure, message?: string, decision: "denied" | "failed" = "denied"): void {
    if (this.#record.protocol === "socks5") {
      this.#refuseRaw(reason, socks5Reply(SOCKS_REPLY[reason] ?? Socks5Reply.generalFailure), decision);
      return;
    }
    if (this.#record.protocol === "unknown") this.#record.protocol = "http-forward";
    const status = HTTP_STATUS[reason];
    this.#refuseRaw(reason, proxyErrorResponse(status, reason, message ?? MESSAGES[reason] ?? reason.replaceAll("_", " ")), decision);
  }

  #refuseRaw(reason: EgressRefusal | EgressFailure, response?: Buffer, decision: "denied" | "failed" = "denied"): void {
    if (this.#phase === "closing" || this.#phase === "closed") return;
    this.#phase = "closing";
    this.#clearTimers();
    this.#controller.abort();
    this.#record.decision = decision;
    this.#record.reason = reason;
    this.#upstream?.destroy();
    if (response) this.#client.end(response);
    else this.#client.end();
    // Give the client a moment to read the refusal, then make sure the socket is gone.
    this.#flushTimer = unref(setTimeout(() => this.close("client_closed"), DENIAL_FLUSH_MS));
  }

  #clearHandshakeTimer(): void {
    if (this.#handshakeTimer) clearTimeout(this.#handshakeTimer);
    this.#handshakeTimer = undefined;
  }

  #clearTimers(): void {
    this.#clearHandshakeTimer();
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#idleTimer = undefined;
    this.#flushTimer = undefined;
  }
}

/** Client-supplied names go into diagnostics; keep them printable and bounded. */
function displayHost(host: string): string {
  return host.replace(/[^\x21-\x7e]/g, "?").slice(0, 255);
}

function unref<T extends ReturnType<typeof setTimeout>>(timer: T): T {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}
