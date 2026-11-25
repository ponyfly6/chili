import { normalizeTargetHost, type EgressTarget } from "./admission.js";

/**
 * HTTP/1.x proxy request handling: CONNECT tunnels and absolute-form forward
 * requests. A forward connection carries exactly one request: its head and its
 * framed body go upstream, later client bytes never do, and the connection ends
 * when the first final response is complete. That keeps one origin per client
 * connection even if the client pipelines or the origin keeps the socket alive.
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
/** Never dropped because a `Connection` header lists them: they define the message framing. */
const FRAMING_HEADERS = new Set(["content-length", "transfer-encoding", "host"]);

export interface HttpHeader {
  name: string;
  value: string;
}

export type BodyFraming =
  | { kind: "none" }
  | { kind: "length"; length: number }
  | { kind: "chunked" }
  | { kind: "until-close" };

export type ParsedProxyRequest =
  | { kind: "connect"; target: EgressTarget; version: string }
  | {
    kind: "forward";
    method: string;
    target: EgressTarget;
    path: string;
    version: string;
    headers: readonly HttpHeader[];
    body: Exclude<BodyFraming, { kind: "until-close" }>;
  };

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
  const headers = parseHeaderLines(lines);
  if (!headers) return { status: 400, message: "malformed header line" };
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
  const body = requestBodyFraming(headers);
  if ("status" in body) return body;
  return { kind: "forward", method, target, path, version, headers, body };
}

function parseHeaderLines(lines: readonly string[]): HttpHeader[] | undefined {
  const headers: HttpHeader[] = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0 || /^[ \t]/.test(line)) return undefined; // no obs-fold
    const name = line.slice(0, colon);
    if (!TOKEN.test(name)) return undefined;
    const value = line.slice(colon + 1).trim();
    if (/[\r\n\0]/.test(value)) return undefined;
    headers.push({ name, value });
  }
  return headers;
}

/**
 * Request body framing (RFC 9112 §6). Ambiguous framing is refused instead of
 * guessed: both Content-Length and Transfer-Encoding, more than one
 * Content-Length, or a transfer coding other than plain `chunked`.
 */
export function requestBodyFraming(headers: readonly HttpHeader[]): Exclude<BodyFraming, { kind: "until-close" }> | HttpRequestError {
  const lengths = headers.filter((header) => header.name.toLowerCase() === "content-length");
  const codings = headers.filter((header) => header.name.toLowerCase() === "transfer-encoding");
  if (lengths.length && codings.length) return { status: 400, message: "both Content-Length and Transfer-Encoding" };
  if (lengths.length > 1) return { status: 400, message: "duplicate Content-Length" };
  if (codings.length) {
    const tokens = codings.flatMap((header) => header.value.split(",")).map((token) => token.trim().toLowerCase());
    if (tokens.length !== 1 || tokens[0] !== "chunked") return { status: 400, message: "only Transfer-Encoding: chunked is supported" };
    return { kind: "chunked" };
  }
  const length = lengths[0]?.value;
  if (length === undefined) return { kind: "none" };
  if (!/^\d{1,15}$/.test(length)) return { status: 400, message: "invalid Content-Length" };
  const value = Number(length);
  return value === 0 ? { kind: "none" } : { kind: "length", length: value };
}

/** Response body framing; ambiguity falls back to "until the origin closes". */
export function responseBodyFraming(status: number, requestMethod: string, headers: readonly HttpHeader[]): BodyFraming {
  if (requestMethod === "HEAD" || (status >= 100 && status < 200) || status === 204 || status === 304) return { kind: "none" };
  const codings = headers.filter((header) => header.name.toLowerCase() === "transfer-encoding");
  if (codings.length) {
    const tokens = codings.flatMap((header) => header.value.split(",")).map((token) => token.trim().toLowerCase());
    return tokens[tokens.length - 1] === "chunked" ? { kind: "chunked" } : { kind: "until-close" };
  }
  const lengths = [...new Set(headers.filter((header) => header.name.toLowerCase() === "content-length").map((header) => header.value))];
  if (lengths.length !== 1 || !/^\d{1,15}$/.test(lengths[0]!)) return { kind: "until-close" };
  const length = Number(lengths[0]);
  return length === 0 ? { kind: "none" } : { kind: "length", length };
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
      .filter((token) => token && !FRAMING_HEADERS.has(token)),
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

export class HttpFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HttpFramingError";
  }
}

/**
 * Tracks a chunked body (RFC 9112 §7.1) byte by byte without decoding it, so
 * the raw bytes can be forwarded and the exact end of the message is known.
 */
export class ChunkedBodyTracker {
  #state: "size" | "data" | "data-cr" | "data-lf" | "trailer" = "size";
  #line = "";
  #remaining = 0;
  #trailerBytes = 0;
  #done = false;

  constructor(private readonly maxLineBytes = 4_096, private readonly maxTrailerBytes = 16_384) {}

  get done(): boolean {
    return this.#done;
  }

  /** Bytes of `chunk` that belong to this body; throws `HttpFramingError` on malformed framing. */
  push(chunk: Buffer): number {
    let index = 0;
    while (index < chunk.length && !this.#done) {
      switch (this.#state) {
        case "data": {
          const take = Math.min(this.#remaining, chunk.length - index);
          index += take;
          this.#remaining -= take;
          if (this.#remaining === 0) this.#state = "data-cr";
          break;
        }
        case "data-cr":
          if (chunk[index++] !== 0x0d) throw new HttpFramingError("chunk data not followed by CRLF");
          this.#state = "data-lf";
          break;
        case "data-lf":
          if (chunk[index++] !== 0x0a) throw new HttpFramingError("chunk data not followed by CRLF");
          this.#state = "size";
          break;
        default: {
          const byte = chunk[index++]!;
          if (byte !== 0x0a) {
            this.#line += String.fromCharCode(byte);
            if (this.#line.length > this.maxLineBytes) throw new HttpFramingError("chunk line too long");
            if (this.#state === "trailer" && (this.#trailerBytes += 1) > this.maxTrailerBytes) throw new HttpFramingError("trailer too large");
            break;
          }
          if (!this.#line.endsWith("\r")) throw new HttpFramingError("bare LF in chunked body");
          const line = this.#line.slice(0, -1);
          this.#line = "";
          if (this.#state === "size") this.#onSizeLine(line);
          else this.#onTrailerLine(line);
        }
      }
    }
    return index;
  }

  #onSizeLine(line: string): void {
    const match = /^([0-9A-Fa-f]{1,15})[ \t]*(?:;[^\r\n\0]*)?$/.exec(line);
    if (!match) throw new HttpFramingError("malformed chunk size");
    const size = Number.parseInt(match[1]!, 16);
    if (size === 0) {
      this.#state = "trailer";
      return;
    }
    this.#remaining = size;
    this.#state = "data";
  }

  #onTrailerLine(line: string): void {
    if (line === "") {
      this.#done = true;
      return;
    }
    const colon = line.indexOf(":");
    if (colon <= 0 || !TOKEN.test(line.slice(0, colon))) throw new HttpFramingError("malformed trailer field");
  }
}

/** Counts how many bytes of a request body remain to forward; done once the framed body has passed. */
export class RequestBodyLimiter {
  #remaining: number;
  readonly #chunked: ChunkedBodyTracker | undefined;

  constructor(framing: Exclude<BodyFraming, { kind: "until-close" }>) {
    this.#remaining = framing.kind === "length" ? framing.length : 0;
    this.#chunked = framing.kind === "chunked" ? new ChunkedBodyTracker() : undefined;
  }

  get done(): boolean {
    return this.#chunked ? this.#chunked.done : this.#remaining === 0;
  }

  /** The prefix of `chunk` that is still part of the request; the rest must not reach the origin. */
  take(chunk: Buffer): Buffer {
    if (this.#chunked) return chunk.subarray(0, this.#chunked.push(chunk));
    const take = Math.min(this.#remaining, chunk.length);
    this.#remaining -= take;
    return chunk.subarray(0, take);
  }
}

export interface ResponsePush {
  /** Bytes to send to the client now. */
  out: Buffer;
  /** The first final response is complete; nothing more may be relayed. */
  done: boolean;
  /** `101 Switching Protocols` was relayed; both directions are raw from now on. */
  upgraded: boolean;
}

/**
 * Relays the response to the single forwarded request. Interim 1xx heads pass
 * through; the final head is rewritten to `Connection: close`; the body is
 * framed (Content-Length / chunked / until close) so the proxy knows when the
 * response ended. Malformed heads or bodies fall back to raw relay until close.
 */
export class ResponseForwarder {
  #buffer: Buffer = Buffer.alloc(0);
  #phase: "head" | "body" | "raw" | "done" = "head";
  #remaining = 0;
  #chunked: ChunkedBodyTracker | undefined;
  #untilClose = false;
  #upgraded = false;

  constructor(private readonly maxHeadBytes: number, private readonly requestMethod: string) {}

  push(chunk: Buffer): ResponsePush {
    const out: Buffer[] = [];
    let input = chunk;
    while (input.length && this.#phase !== "done") {
      if (this.#phase === "raw") {
        out.push(input);
        break;
      }
      if (this.#phase === "body") {
        input = this.#body(input, out);
        continue;
      }
      this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, input]) : input;
      input = Buffer.alloc(0);
      const end = findHeadEnd(this.#buffer);
      if (end < 0) {
        if (this.#buffer.length > this.maxHeadBytes) this.#toRaw(out);
        break;
      }
      const head = this.#buffer.subarray(0, end);
      input = this.#buffer.subarray(end);
      this.#buffer = Buffer.alloc(0);
      const text = head.toString("latin1");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1] ?? Number.NaN);
      const headers = parseHeaderLines(text.slice(0, -4).split("\r\n").slice(1));
      if (!Number.isInteger(status) || !headers) {
        out.push(head);
        this.#phase = "raw";
        continue;
      }
      if (status === 101) {
        out.push(head);
        this.#upgraded = true;
        this.#phase = "raw";
        continue;
      }
      if (status >= 100 && status < 200) {
        out.push(head);
        continue;
      }
      out.push(rewriteConnectionClose(text));
      const framing = responseBodyFraming(status, this.requestMethod, headers);
      if (framing.kind === "none") {
        this.#phase = "done";
      } else {
        this.#phase = "body";
        this.#remaining = framing.kind === "length" ? framing.length : 0;
        this.#chunked = framing.kind === "chunked" ? new ChunkedBodyTracker() : undefined;
        this.#untilClose = framing.kind === "until-close";
      }
    }
    return { out: out.length === 1 ? out[0]! : Buffer.concat(out), done: this.#phase === "done", upgraded: this.#upgraded };
  }

  #body(input: Buffer, out: Buffer[]): Buffer {
    if (this.#untilClose) {
      out.push(input);
      return Buffer.alloc(0);
    }
    if (this.#chunked) {
      let used: number;
      try {
        used = this.#chunked.push(input);
      } catch {
        // The origin's framing is broken; relay what it sends until it closes.
        this.#chunked = undefined;
        this.#untilClose = true;
        out.push(input);
        return Buffer.alloc(0);
      }
      out.push(input.subarray(0, used));
      if (this.#chunked.done) this.#phase = "done";
      return Buffer.alloc(0);
    }
    const take = Math.min(this.#remaining, input.length);
    out.push(input.subarray(0, take));
    this.#remaining -= take;
    if (this.#remaining === 0) this.#phase = "done";
    return Buffer.alloc(0);
  }

  #toRaw(out: Buffer[]): void {
    out.push(this.#buffer);
    this.#buffer = Buffer.alloc(0);
    this.#phase = "raw";
  }
}

function rewriteConnectionClose(head: string): Buffer {
  const lines = head.slice(0, -4).split("\r\n");
  const kept = lines.filter((line, index) => {
    if (index === 0) return true;
    const name = line.slice(0, line.indexOf(":")).trim().toLowerCase();
    return name !== "connection" && name !== "keep-alive" && name !== "proxy-connection";
  });
  kept.push("Connection: close");
  return Buffer.from(`${kept.join("\r\n")}\r\n\r\n`, "latin1");
}
