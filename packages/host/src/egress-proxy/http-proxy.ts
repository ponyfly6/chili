import { normalizeTargetHost, type EgressTarget } from "./admission.js";

/**
 * HTTP/1.x proxy request handling: CONNECT tunnels and absolute-form forward
 * requests. Only the request head is parsed; bodies stream through unchanged.
 */

const HEAD_TERMINATOR = Buffer.from("\r\n\r\n", "latin1");
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
]);

export interface HttpHeader {
  name: string;
  value: string;
}

export type ParsedProxyRequest =
  | { kind: "connect"; target: EgressTarget; version: string }
  | { kind: "forward"; method: string; target: EgressTarget; path: string; version: string; headers: readonly HttpHeader[] };

export interface HttpRequestError {
  status: 400 | 405 | 431 | 505;
  message: string;
}

/** Index just past the blank line that ends a head, or -1 when more bytes are needed. */
export function findHeadEnd(buffer: Buffer): number {
  const index = buffer.indexOf(HEAD_TERMINATOR);
  return index < 0 ? -1 : index + HEAD_TERMINATOR.length;
}

export function parseProxyRequestHead(head: Buffer): ParsedProxyRequest | HttpRequestError {
  const text = head.toString("latin1");
  const lines = text.slice(0, text.length - 4).split("\r\n");
  const requestLine = lines.shift() ?? "";
  const parts = requestLine.split(" ");
  if (parts.length !== 3) return { status: 400, message: "malformed request line" };
  const [method = "", requestTarget = "", version = ""] = parts;
  if (!TOKEN.test(method)) return { status: 400, message: "malformed method" };
  if (version !== "HTTP/1.1" && version !== "HTTP/1.0") return { status: 505, message: "only HTTP/1.0 and HTTP/1.1 are supported" };
  const headers: HttpHeader[] = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0 || /^[ \t]/.test(line)) return { status: 400, message: "malformed header line" };
    const name = line.slice(0, colon);
    if (!TOKEN.test(name)) return { status: 400, message: "malformed header name" };
    const value = line.slice(colon + 1).trim();
    if (/[\r\n\0]/.test(value)) return { status: 400, message: "malformed header value" };
    headers.push({ name, value });
  }
  if (method === "CONNECT") {
    const target = parseAuthority(requestTarget, undefined);
    if (!target) return { status: 400, message: "CONNECT needs host:port" };
    return { kind: "connect", target, version };
  }
  if (!/^http:\/\//i.test(requestTarget)) {
    if (/^https:\/\//i.test(requestTarget)) return { status: 400, message: "use CONNECT for https:// URLs" };
    return { status: 400, message: "this is a forward proxy: send an absolute http:// URL or use CONNECT" };
  }
  // Keep the origin's path byte-for-byte; only the authority is interpreted.
  const afterScheme = requestTarget.slice("http://".length);
  const pathStart = afterScheme.search(/[/?#]/);
  const rawAuthority = pathStart < 0 ? afterScheme : afterScheme.slice(0, pathStart);
  const authority = rawAuthority.slice(rawAuthority.lastIndexOf("@") + 1); // drop userinfo
  let path = pathStart < 0 ? "/" : afterScheme.slice(pathStart);
  const fragment = path.indexOf("#");
  if (fragment >= 0) path = path.slice(0, fragment);
  if (!path.startsWith("/")) path = `/${path}`;
  const target = parseAuthority(authority, 80);
  if (!target) return { status: 400, message: "malformed URL authority" };
  return { kind: "forward", method, target, path, version, headers };
}

/** Parses `host:port` / `[v6]:port`; `defaultPort` fills a missing port when given. */
export function parseAuthority(authority: string, defaultPort: number | undefined): EgressTarget | undefined {
  let hostPart: string;
  let portPart: string | undefined;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) return undefined;
    hostPart = authority.slice(0, close + 1);
    const rest = authority.slice(close + 1);
    if (rest && !rest.startsWith(":")) return undefined;
    portPart = rest ? rest.slice(1) : undefined;
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon < 0) {
      hostPart = authority;
    } else {
      hostPart = authority.slice(0, colon);
      portPart = authority.slice(colon + 1);
      if (hostPart.includes(":")) return undefined; // bare IPv6 must be bracketed
    }
  }
  const host = normalizeTargetHost(hostPart);
  if (host === undefined) return undefined;
  if (portPart === undefined) return defaultPort === undefined ? undefined : { host, port: defaultPort };
  if (!/^\d{1,5}$/.test(portPart)) return undefined;
  return { host, port: Number(portPart) };
}

/** Origin-form request head for the upstream, with proxy-only headers removed and `Connection: close`. */
export function buildForwardRequestHead(request: Extract<ParsedProxyRequest, { kind: "forward" }>): Buffer {
  const connectionTokens = new Set(
    request.headers
      .filter((header) => header.name.toLowerCase() === "connection")
      .flatMap((header) => header.value.split(","))
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
  const upgrade = connectionTokens.has("upgrade")
    ? request.headers.find((header) => header.name.toLowerCase() === "upgrade")
    : undefined;
  const lines = [`${request.method} ${request.path} ${request.version}`, `Host: ${formatHostHeader(request.target)}`];
  for (const header of request.headers) {
    const name = header.name.toLowerCase();
    if (name === "host" || HOP_BY_HOP.has(name) || connectionTokens.has(name)) continue;
    lines.push(`${header.name}: ${header.value}`);
  }
  if (upgrade) {
    lines.push(`Upgrade: ${upgrade.value}`, "Connection: Upgrade");
  } else {
    // One origin per client connection: every new request opens a new, re-admitted connection.
    lines.push("Connection: close");
  }
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

function formatHostHeader(target: EgressTarget): string {
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return target.port === 80 ? host : `${host}:${target.port}`;
}

export function connectEstablishedResponse(): Buffer {
  return Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n", "latin1");
}

const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  403: "Forbidden",
  405: "Method Not Allowed",
  408: "Request Timeout",
  431: "Request Header Fields Too Large",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
};

/** A short plain-text error from the proxy itself; `reason` is exposed for diagnostics. */
export function proxyErrorResponse(status: number, reason: string, message: string): Buffer {
  const body = `Chili egress proxy: ${message}\n`;
  return Buffer.from([
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}`,
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    `X-Chili-Egress-Reason: ${reason}`,
    "",
    body,
  ].join("\r\n"), "utf8");
}

/**
 * Rewrites the first final (non-1xx) response head so the client sees
 * `Connection: close` and cannot reuse the connection for another origin.
 * Interim 1xx heads pass through; `101 Switching Protocols` switches to raw.
 * Malformed or oversized heads fall back to raw passthrough.
 */
export class ResponseHeadRewriter {
  #buffer: Buffer = Buffer.alloc(0);
  #done = false;

  constructor(private readonly maxHeadBytes: number) {}

  /** Returns the bytes to send to the client now. */
  push(chunk: Buffer): Buffer {
    if (this.#done) return chunk;
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    const out: Buffer[] = [];
    while (!this.#done) {
      const end = findHeadEnd(this.#buffer);
      if (end < 0) {
        if (this.#buffer.length > this.maxHeadBytes) this.#finish(out, this.#buffer);
        break;
      }
      const head = this.#buffer.subarray(0, end);
      const rest = this.#buffer.subarray(end);
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.toString("latin1", 0, Math.min(head.length, 32)))?.[1];
      if (!status) {
        this.#finish(out, this.#buffer);
        break;
      }
      const code = Number(status);
      if (code >= 100 && code < 200 && code !== 101) {
        out.push(head);
        this.#buffer = rest;
        continue;
      }
      out.push(code === 101 ? head : rewriteConnectionClose(head));
      this.#finish(out, rest);
    }
    return out.length === 1 ? out[0]! : Buffer.concat(out);
  }

  #finish(out: Buffer[], rest: Buffer): void {
    if (rest.length) out.push(rest);
    this.#buffer = Buffer.alloc(0);
    this.#done = true;
  }
}

function rewriteConnectionClose(head: Buffer): Buffer {
  const lines = head.toString("latin1").slice(0, -4).split("\r\n");
  const kept = lines.filter((line, index) => {
    if (index === 0) return true;
    const name = line.slice(0, line.indexOf(":")).trim().toLowerCase();
    return name !== "connection" && name !== "keep-alive" && name !== "proxy-connection";
  });
  kept.push("Connection: close");
  return Buffer.from(`${kept.join("\r\n")}\r\n\r\n`, "latin1");
}
