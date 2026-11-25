import { connect, isIP } from "node:net";
import type { Duplex } from "node:stream";

export interface EgressUpstreamConnectRequest {
  /** IP literal already admitted by the address policy. The connector must dial exactly this. */
  address: string;
  family: 4 | 6;
  port: number;
  /** The host the client asked for; informational only, never resolved again. */
  host: string;
  timeoutMs: number;
  signal: AbortSignal;
}

/** Opens the upstream TCP stream. Injectable so tests can map simulated public IPs to local listeners. */
export type EgressUpstreamConnector = (request: EgressUpstreamConnectRequest) => Promise<Duplex>;

export type EgressConnectFailure = "connect_refused" | "connect_timeout" | "connect_unreachable" | "connect_failed";

export class EgressConnectError extends Error {
  constructor(readonly failure: EgressConnectFailure, message: string = failure) {
    super(message);
    this.name = "EgressConnectError";
  }
}

/** Dials the admitted IP directly; a non-IP address is refused so no DNS lookup can happen here. */
export const directConnector: EgressUpstreamConnector = (request) => new Promise<Duplex>((resolve, reject) => {
  if (isIP(request.address) !== request.family) {
    reject(new EgressConnectError("connect_failed", "upstream address is not an IP literal"));
    return;
  }
  if (request.signal.aborted) {
    reject(new EgressConnectError("connect_failed", "aborted"));
    return;
  }
  const socket = connect({ host: request.address, port: request.port, family: request.family, allowHalfOpen: true });
  // Keep a listener for the whole socket lifetime so a late error is never unhandled.
  socket.on("error", () => {});
  let settled = false;
  const finish = (error?: EgressConnectError) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    request.signal.removeEventListener("abort", onAbort);
    if (error) {
      socket.destroy();
      reject(error);
    } else {
      resolve(socket);
    }
  };
  const onAbort = () => finish(new EgressConnectError("connect_failed", "aborted"));
  const timer = setTimeout(() => finish(new EgressConnectError("connect_timeout")), request.timeoutMs);
  request.signal.addEventListener("abort", onAbort, { once: true });
  socket.once("connect", () => finish());
  socket.once("error", (error: NodeJS.ErrnoException) => finish(new EgressConnectError(connectFailure(error.code), error.code ?? "connect failed")));
});

export function connectFailure(code: string | undefined): EgressConnectFailure {
  switch (code) {
    case "ECONNREFUSED":
      return "connect_refused";
    case "ETIMEDOUT":
      return "connect_timeout";
    case "ENETUNREACH":
    case "EHOSTUNREACH":
    case "EADDRNOTAVAIL":
      return "connect_unreachable";
    default:
      return "connect_failed";
  }
}
