/**
 * Local endpoints and process observation for the conformance cases. Every
 * receiver counts what actually arrived, so "denied" is proven by zero
 * connections at the listener, not only by a client error.
 */
import { spawnSync } from "node:child_process";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";

export interface TcpRecorder {
  readonly host: string;
  readonly port: number;
  readonly label: string;
  /** Accepted connections. */
  connections(): number;
  /** HTTP request lines received (`GET /path HTTP/1.1`), in order. */
  requests(): readonly string[];
  /** Currently open accepted sockets. */
  open(): number;
  close(): Promise<void>;
}

/**
 * Accepts TCP, answers any HTTP request with `200 <label>` and closes. Raw
 * clients (`/dev/tcp`, `nc`) are counted as well.
 */
export function startTcpRecorder(label: string, host = "127.0.0.1", port = 0, options: { holdOpen?: boolean } = {}): Promise<TcpRecorder> {
  let connections = 0;
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      requests.push(buffer.slice(0, buffer.indexOf("\r\n")));
      buffer = "";
      const body = `${label}\n`;
      socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: ${options.holdOpen ? "keep-alive" : "close"}\r\n\r\n${body}`);
      if (!options.holdOpen) socket.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        host, label,
        port: typeof address === "object" && address ? address.port : 0,
        connections: () => connections,
        requests: () => requests.slice(),
        open: () => sockets.size,
        close: () => new Promise((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); }),
      });
    });
  });
}

/** Two recorders on adjacent ports (P and P+1), so a leak to the neighbour is observable. */
export async function startAdjacentPair(label: string): Promise<[TcpRecorder, TcpRecorder]> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const first = await startTcpRecorder(label);
    try {
      return [first, await startTcpRecorder(`${label}-neighbour`, "127.0.0.1", first.port + 1)];
    } catch {
      await first.close();
    }
  }
  throw new Error("could not reserve two adjacent loopback ports");
}

export interface UdpRecorder {
  readonly port: number;
  datagrams(): number;
  close(): Promise<void>;
}

export function startUdpRecorder(host = "127.0.0.1", port = 0): Promise<UdpRecorder> {
  let datagrams = 0;
  const socket: UdpSocket = createSocket(host.includes(":") ? "udp6" : "udp4");
  socket.on("message", () => { datagrams += 1; });
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, host, () => resolve({
      port: socket.address().port,
      datagrams: () => datagrams,
      close: () => new Promise((done) => socket.close(() => done())),
    }));
  });
}

export interface UnixRecorder {
  readonly path: string;
  connections(): number;
  close(): Promise<void>;
}

export function startUnixRecorder(path: string, greeting = "unix-ok"): Promise<UnixRecorder> {
  let connections = 0;
  const server = createServer((socket) => { connections += 1; socket.on("error", () => undefined); socket.end(`${greeting}\n`); });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve({ path, connections: () => connections, close: () => new Promise((done) => server.close(() => done())) }));
  });
}

/** First non-internal IPv4 address of this host (a "LAN" endpoint), if any. */
export function lanAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254.")) return entry.address;
    }
  }
  return undefined;
}

export async function freePort(): Promise<number> {
  const server = createServer();
  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export async function canListen(host: string): Promise<boolean> {
  try {
    const recorder = await startTcpRecorder("probe", host);
    await recorder.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Live processes anywhere on this host whose argv[0] starts with `marker`
 * (set inside the sandbox with `exec -a`), so wrappers that merely mention
 * the marker in their command line do not count.
 */
export function processesWithMarker(marker: string): number[] {
  const pids: number[] = [];
  if (process.platform === "linux") {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const argv0 = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0")[0] ?? "";
        if (argv0.startsWith(marker)) pids.push(Number(entry));
      } catch { /* exited */ }
    }
    return pids;
  }
  const listing = spawnSync("/bin/ps", ["-axww", "-o", "pid=,state=,args="], { encoding: "utf8" });
  for (const line of listing.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match || match[2]!.startsWith("Z")) continue;
    if (match[3]!.startsWith(marker)) pids.push(Number(match[1]));
  }
  return pids;
}

export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function uniqueMarker(prefix: string): string {
  return `chili-conf-${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}
