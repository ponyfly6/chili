import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { promisify } from "node:util";
import { isPublicAddress } from "./address-policy.js";
import type { EgressResolver } from "./admission.js";
import { directConnector, type EgressUpstreamConnector } from "./connector.js";
import { applyEgressProxyEnv, detectSshProxyTool } from "./env.js";
import { createEgressProxyManager, type EgressProxyGrant, type EgressProxyManager } from "./manager.js";
import { startOrigin, startTrap, type OriginServer, type TrapServer } from "./test-harness.js";

/**
 * Real clients against the proxy, configured only through the injected env.
 * Targets are local listeners behind simulated public IPs; nothing leaves 127.0.0.1.
 */

const run = promisify(execFile);
const which = (name: string) => Bun.which(name) ?? undefined;
const curl = which("curl");
const ssh = which("ssh");
const curlTest = curl ? test : test.skip;
const sshTest = ssh && detectSshProxyTool() ? test : test.skip;

const PUBLIC_A = "198.51.100.10";
const PUBLIC_B = "198.51.100.20";
const PUBLIC_SSH = "198.51.100.22";

let originA: OriginServer;
let originB: OriginServer;
let trap: TrapServer;
let sshServer: { port: number; banners: string[]; close(): Promise<void> };
let manager: EgressProxyManager;
let grant: EgressProxyGrant;
const dials: string[] = [];

beforeAll(async () => {
  originA = await startOrigin("A", { redirectTo: "http://private.redirect.test/landing" });
  originB = await startOrigin("B");
  trap = await startTrap();
  sshServer = await startFakeSshServer();
  const simulated = new Map([[PUBLIC_A, originA.port], [PUBLIC_B, originB.port], [PUBLIC_SSH, sshServer.port]]);
  const answers: Record<string, string[]> = {
    "alpha.public.test": [PUBLIC_A],
    "beta.public.test": [PUBLIC_B],
    "git.public.test": [PUBLIC_SSH],
    "private.redirect.test": ["10.9.8.7"],
    "metadata.evil.test": ["169.254.169.254"],
  };
  const resolver: EgressResolver = async (host) => {
    const answer = answers[host];
    if (!answer) throw new Error(`ENOTFOUND ${host}`);
    return answer;
  };
  const connect: EgressUpstreamConnector = (request) => {
    dials.push(request.address);
    return directConnector({ ...request, address: "127.0.0.1", family: 4, port: simulated.get(request.address) ?? trap.port });
  };
  manager = createEgressProxyManager({
    resolver,
    connect,
    isPublicAddress: (address) => simulated.has(address) || isPublicAddress(address),
  });
  grant = await manager.openGrant({ leaseId: "lease-clients" });
});

afterAll(async () => {
  await manager.close();
  await Promise.all([originA.close(), originB.close(), trap.close(), sshServer.close()]);
});

function childEnv(overrides: Record<string, string> = {}): Record<string, string> {
  // Start from a minimal env so the developer's own proxy settings cannot leak in.
  return { ...applyEgressProxyEnv({ PATH: process.env.PATH ?? "/usr/bin:/bin" }, grant), ...overrides };
}

async function curlRequest(args: string[], env: Record<string, string>): Promise<{ status: number; body: string }> {
  const { stdout } = await run(curl!, ["-sS", "--max-time", "5", "-w", "\n%{http_code}", ...args], { env, timeout: 10_000 });
  const split = stdout.lastIndexOf("\n");
  return { status: Number(stdout.slice(split + 1)), body: stdout.slice(0, split) };
}

describe("real clients configured by the injected env", () => {
  curlTest("curl uses http_proxy for HTTP and reaches two unrelated public targets", async () => {
    const env = childEnv();
    expect(await curlRequest(["http://alpha.public.test/env-http"], env)).toEqual({ status: 200, body: "origin=A GET /env-http host=alpha.public.test body=" });
    expect(await curlRequest(["http://beta.public.test/env-http"], env)).toEqual({ status: 200, body: "origin=B GET /env-http host=beta.public.test body=" });
  });

  curlTest("curl tunnels with CONNECT (--proxytunnel) through the same port", async () => {
    const response = await curlRequest(["--proxytunnel", "http://beta.public.test/connect"], childEnv());
    expect(response).toEqual({ status: 200, body: "origin=B GET /connect host=beta.public.test body=" });
  });

  curlTest("curl uses ALL_PROXY=socks5h:// and lets the proxy resolve the name", async () => {
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", ALL_PROXY: grant.env.ALL_PROXY! };
    expect(await curlRequest(["http://alpha.public.test/socks"], env)).toEqual({ status: 200, body: "origin=A GET /socks host=alpha.public.test body=" });
  });

  curlTest("a followed redirect to a private host is refused on the client's new connection", async () => {
    const response = await curlRequest(["-L", "http://alpha.public.test/redirect"], childEnv());
    expect(response.status).toBe(403);
    expect(response.body).toContain("not a public internet address");
    const metadata = await curlRequest(["http://metadata.evil.test/latest/meta-data/"], childEnv());
    expect(metadata.status).toBe(403);
    expect(trap.connections()).toBe(0);
    expect(dials).not.toContain("10.9.8.7");
    expect(dials).not.toContain("169.254.169.254");
  });

  sshTest("GIT_SSH_COMMAND routes ssh through ProxyCommand (nc -X 5) to the public target", async () => {
    expect(grant.ssh.status).toBe("proxied");
    const command = `${grant.env.GIT_SSH_COMMAND} -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -p 22 git@git.public.test true`;
    // The fake server sends a banner and hangs up, so ssh fails after the identification exchange.
    await run("/bin/sh", ["-c", command], { env: childEnv(), timeout: 15_000 }).catch(() => undefined);
    expect(sshServer.banners.length).toBeGreaterThanOrEqual(1);
    expect(sshServer.banners[0]).toStartWith("SSH-2.0-");
    expect(dials).toContain(PUBLIC_SSH);
  });
});

async function startFakeSshServer(): Promise<{ port: number; banners: string[]; close(): Promise<void> }> {
  const banners: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.write("SSH-2.0-ChiliFakeSSH_1.0\r\n");
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      const newline = text.indexOf("\n");
      if (newline >= 0) {
        banners.push(text.slice(0, newline).trim());
        socket.destroy();
      }
    });
  });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  return {
    port,
    banners,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
