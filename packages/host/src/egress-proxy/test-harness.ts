import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";

/**
 * Local socket fixtures for the egress proxy tests. Nothing here touches the
 * public internet: "public" targets are local listeners behind simulated IPs.
 */

export interface OriginServer {
  readonly name: string;
  readonly port: number;
  /** Accepted TCP connections. */
  connections(): number;
  /** Request heads received, in order. */
  requests(): readonly string[];
  /** Live accepted sockets (to observe forced disconnects). */
  sockets(): readonly Socket[];
  close(): Promise<void>;
}

export interface OriginOptions {
  /** `GET /redirect` answers 302 with this Location. */
  redirectTo?: string;
  /** Ignore `Connection: close` and keep the socket open (a misbehaving origin). */
  ignoreConnectionClose?: boolean;
}

/** Minimal HTTP/1.1 origin: answers `origin=<name> <method> <path> host=<Host> body=<body>`. */
export async function startOrigin(name: string, options: OriginOptions = {}): Promise<OriginServer> {
  let connections = 0;
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString("latin1");
        const length = Number(/\r\ncontent-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
        if (buffer.length < end + 4 + length) return;
        const body = buffer.subarray(end + 4, end + 4 + length).toString("utf8");
        buffer = buffer.subarray(end + 4 + length);
        requests.push(head);
        const [method = "", path = ""] = head.split("\r\n")[0]?.split(" ") ?? [];
        const host = /\r\nhost:\s*([^\r\n]*)/i.exec(head)?.[1] ?? "";
        const close = /\r\nconnection:\s*close/i.test(head) && !options.ignoreConnectionClose;
        const bulk = /^\/bulk\?bytes=(\d+)$/.exec(path);
        if (bulk) {
          const size = Number(bulk[1]);
          socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${size}\r\n\r\n`);
          socket.write(Buffer.alloc(size, 0x61));
        } else if (path === "/upload-size") {
          const text = `received=${Buffer.byteLength(body)}`;
          socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${text.length}\r\n\r\n${text}`);
        } else if (path === "/redirect" && options.redirectTo) {
          socket.write(`HTTP/1.1 302 Found\r\nLocation: ${options.redirectTo}\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n`);
        } else {
          const text = `origin=${name} ${method} ${path} host=${host} body=${body}`;
          socket.write(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\n\r\n${text}`);
        }
        if (close) {
          socket.end();
          return;
        }
      }
    });
  });
  const port = await listenLocal(server);
  return {
    name,
    port,
    connections: () => connections,
    requests: () => requests.slice(),
    sockets: () => [...sockets],
    close: () => closeServer(server, sockets),
  };
}

export interface RecorderServer {
  readonly port: number;
  /** Raw bytes received, per accepted connection. */
  received(): readonly string[];
  /** Resolves once every accepted connection has closed. */
  allClosed(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Records raw upstream bytes and answers once `respondWhen(raw)` holds. It never
 * closes on its own (a keep-alive origin), so the proxy must end the exchange.
 */
export async function startRecorder(respondWhen: (raw: string) => boolean, response: string): Promise<RecorderServer> {
  const received: string[] = [];
  const sockets = new Set<Socket>();
  const closed: Promise<void>[] = [];
  const server = createServer((socket) => {
    const index = received.push("") - 1;
    sockets.add(socket);
    socket.on("error", () => {});
    closed.push(new Promise((resolve) => socket.on("close", () => {
      sockets.delete(socket);
      resolve();
    })));
    let answered = false;
    socket.on("data", (chunk: Buffer) => {
      received[index] += chunk.toString("latin1");
      if (!answered && respondWhen(received[index]!)) {
        answered = true;
        socket.write(response);
      }
    });
  });
  const port = await listenLocal(server);
  return {
    port,
    received: () => received.slice(),
    allClosed: async () => {
      await Promise.all(closed);
    },
    close: () => closeServer(server, sockets),
  };
}

export interface TrapServer {
  readonly port: number;
  connections(): number;
  close(): Promise<void>;
}

/** Stands in for every non-public address: any connection that reaches it is a test failure. */
export async function startTrap(): Promise<TrapServer> {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.destroy();
  });
  const port = await listenLocal(server);
  return { port, connections: () => connections, close: () => closeServer(server, sockets) };
}

export function connectTcp(port: number, host = "127.0.0.1"): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    socket.once("connect", () => {
      socket.off("error", reject);
      socket.on("error", () => {});
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

export interface HttpResponse {
  status: number;
  head: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Reads exactly one HTTP response (head + Content-Length body, or until close).
 * Bytes after the response stay unread in `leftover`.
 */
export function readHttpResponse(
  socket: Socket,
  timeoutMs = 3_000,
  options: { connect?: boolean } = {},
): Promise<HttpResponse & { leftover: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error(`timed out waiting for HTTP response (${buffer.length} bytes)`)), timeoutMs);
    const tryParse = (atClose: boolean): boolean => {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) {
        if (atClose) finish(new Error(`connection closed before a response head (${buffer.toString("latin1")})`));
        return atClose;
      }
      const head = buffer.subarray(0, end).toString("latin1");
      const headers: Record<string, string> = {};
      for (const line of head.split("\r\n").slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      const status = Number(head.split(" ")[1]);
      const lengthHeader = headers["content-length"];
      // A successful CONNECT response has no body: the tunnel starts right after the head.
      const length = options.connect && status >= 200 && status < 300 ? 0 : lengthHeader === undefined ? undefined : Number(lengthHeader);
      if (length === undefined && !atClose) return false;
      const available = buffer.length - end - 4;
      if (length !== undefined && available < length) {
        if (atClose) finish(new Error("connection closed mid-body"));
        return atClose;
      }
      const bodyEnd = length === undefined ? buffer.length : end + 4 + length;
      finish(undefined, {
        status,
        head,
        headers,
        body: buffer.subarray(end + 4, bodyEnd).toString("utf8"),
        leftover: buffer.subarray(bodyEnd),
      });
      return true;
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      tryParse(false);
    };
    const onClose = () => tryParse(true);
    const finish = (error?: Error, value?: HttpResponse & { leftover: Buffer }) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onClose);
      socket.off("close", onClose);
      if (error) reject(error);
      else resolve(value!);
    };
    socket.on("data", onData);
    socket.on("end", onClose);
    socket.on("close", onClose);
  });
}

/** Sends one raw request to the proxy port and returns the response; the socket is closed after. */
export async function proxyExchange(proxyPort: number, raw: string): Promise<HttpResponse> {
  const socket = await connectTcp(proxyPort);
  try {
    socket.write(raw);
    return await readHttpResponse(socket);
  } finally {
    socket.destroy();
  }
}

export interface ConnectTunnel {
  response: HttpResponse;
  socket: Socket;
}

export async function openConnectTunnel(proxyPort: number, authority: string, extraHeaders = ""): Promise<ConnectTunnel> {
  const socket = await connectTcp(proxyPort);
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${extraHeaders}\r\n`);
  const response = await readHttpResponse(socket, 3_000, { connect: true });
  return { response, socket };
}

/** One HTTP request over an already-open tunnel (CONNECT or SOCKS). */
export async function tunnelRequest(socket: Socket, host: string, path = "/", close = false): Promise<HttpResponse> {
  socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${close ? "Connection: close\r\n" : ""}\r\n`);
  return readHttpResponse(socket);
}

export type Socks5Address = { domain: string } | { ipv4: string } | { ipv6: Uint8Array } | { raw: Buffer };

export interface Socks5Result {
  methodReply: Buffer;
  /** Reply code, or undefined when the proxy closed before replying to the request. */
  reply: number | undefined;
  socket: Socket;
}

export async function socks5Connect(
  proxyPort: number,
  address: Socks5Address,
  port: number,
  options: { command?: number; methods?: number[] } = {},
): Promise<Socks5Result> {
  const socket = await connectTcp(proxyPort);
  const reader = byteReader(socket);
  const methods = options.methods ?? [0x00];
  socket.write(Buffer.from([0x05, methods.length, ...methods]));
  const methodReply = await reader.read(2);
  if (methodReply[1] !== 0x00) return { methodReply, reply: undefined, socket };
  let addressBytes: Buffer;
  if ("domain" in address) addressBytes = Buffer.concat([Buffer.from([0x03, address.domain.length]), Buffer.from(address.domain, "latin1")]);
  else if ("ipv4" in address) addressBytes = Buffer.from([0x01, ...address.ipv4.split(".").map(Number)]);
  else if ("ipv6" in address) addressBytes = Buffer.concat([Buffer.from([0x04]), Buffer.from(address.ipv6)]);
  else addressBytes = address.raw;
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(port);
  socket.write(Buffer.concat([Buffer.from([0x05, options.command ?? 0x01, 0x00]), addressBytes, portBytes]));
  let reply: number | undefined;
  try {
    const head = await reader.read(10);
    reply = head[1];
  } catch {
    reply = undefined;
  }
  reader.release();
  return { methodReply, reply, socket };
}

/** Reads fixed-size chunks; `release()` hands remaining flow back to other listeners. */
function byteReader(socket: Socket) {
  let buffer = Buffer.alloc(0);
  let waiting: { size: number; resolve: (value: Buffer) => void; reject: (error: Error) => void } | undefined;
  let ended = false;
  const pump = () => {
    if (!waiting) return;
    if (buffer.length >= waiting.size) {
      const value = buffer.subarray(0, waiting.size);
      buffer = buffer.subarray(waiting.size);
      const current = waiting;
      waiting = undefined;
      current.resolve(value);
    } else if (ended) {
      const current = waiting;
      waiting = undefined;
      current.reject(new Error("socket closed"));
    }
  };
  const onData = (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    pump();
  };
  const onEnd = () => {
    ended = true;
    pump();
  };
  socket.on("data", onData);
  socket.on("end", onEnd);
  socket.on("close", onEnd);
  return {
    read(size: number): Promise<Buffer> {
      return new Promise((resolve, reject) => {
        waiting = { size, resolve, reject };
        pump();
      });
    },
    release() {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      if (buffer.length) socket.unshift?.(buffer);
    },
  };
}

export function waitForClose(socket: Socket, timeoutMs = 3_000): Promise<void> {
  if (socket.destroyed || socket.closed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("socket did not close")), timeoutMs);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Resolves with the connect error code, or "connected". */
export function probeConnect(port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
  });
}

function listenLocal(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  return new Promise((resolve) => server.close(() => resolve()));
}
