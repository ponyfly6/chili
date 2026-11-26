import { spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxBackend, SandboxCapabilities, SandboxFeatureStatus, SandboxPolicy, SandboxProbeOptions } from "../contract.js";
import { applySandboxEnablementRule, SANDBOX_PROBE_DEADLINE_MS, sandboxProbeVolumes, unknownSandboxFeatures, weakerSandboxCapabilities, withSandboxProbeDeadline } from "../gate.js";
import { HardlinkScanError, scanWriteRootHardlinks, type HardlinkScanLimits } from "../hardlinks.js";
import { cachedProbe, type SandboxProbeCache } from "../probe-cache.js";
import { MACOS_SANDBOX_EXEC, MACOS_SEATBELT_BACKEND_VERSION } from "./constants.js";

type Features = SandboxCapabilities["features"];
const LAUNCH_TIMEOUT_MS = 8_000;

export interface MacOsProbeSettings {
  cache: SandboxProbeCache;
  listen: "refuse" | "port-scoped";
  hardlinkScanLimits?: Partial<HardlinkScanLimits>;
  /** Whole-probe deadline (default `SANDBOX_PROBE_DEADLINE_MS`). */
  deadlineMs?: number;
}

/**
 * Functional probe (design §8.2, second gate in §11 and sandbox/gate.ts). The
 * file cases run on the volume that holds `workspaceRoot` (in a private
 * directory under its `.chili/`), so hard links, write roots and protected
 * objects are proven where the commands will really write; sockets and the
 * private temp directory stay on the system temp volume, as in real launches.
 * Results are cached per OS build, backend version and volume.
 */
export async function probeMacOsSeatbelt(
  backend: SandboxBackend,
  settings: MacOsProbeSettings,
  options: SandboxProbeOptions = {},
): Promise<SandboxCapabilities> {
  if (process.platform !== "darwin" || !existsSync(MACOS_SANDBOX_EXEC)) {
    return unavailable("unknown", "macOS Seatbelt (/usr/bin/sandbox-exec) is not available on this host.");
  }
  const version = `${MACOS_SEATBELT_BACKEND_VERSION} darwin-${release()} build-${osBuild()} listen-${settings.listen}`;
  let volumes: { key: string; bases: string[] } | undefined;
  if (options.workspaceRoot) {
    try {
      volumes = sandboxProbeVolumes(options.workspaceRoot);
    } catch (error) {
      return unavailable("unknown", `Seatbelt probe cannot inspect the workspace ${options.workspaceRoot}: ${error instanceof Error ? error.message : String(error)}`, version);
    }
  }
  const key = volumes ? `${version} ${volumes.key}` : version;
  // The workspace volume always, and `.chili`'s volume too when it lies elsewhere.
  const base = await cachedProbe(settings.cache, key, () => withSandboxProbeDeadline("macos-seatbelt", version,
    settings.deadlineMs ?? SANDBOX_PROBE_DEADLINE_MS, options.signal, async (signal) => {
      let combined: SandboxCapabilities | undefined;
      for (const volumeBase of volumes?.bases ?? [undefined]) {
        const result = await runProbe(backend, version, settings, signal, volumeBase);
        combined = combined ? weakerSandboxCapabilities(combined, result) : result;
        if (!combined.available) break;
      }
      return combined!;
    }));
  if (!base.available || !options.writeRoots?.length) return base;
  try {
    await scanWriteRootHardlinks({
      writeRoots: options.writeRoots,
      ...(settings.hardlinkScanLimits ? { limits: settings.hardlinkScanLimits } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return base;
  } catch (error) {
    if (!(error instanceof HardlinkScanError)) throw error;
    return { ...base, available: false, disabledReason: error.message, features: { ...base.features, hardlinkPrescan: "partial" } };
  }
}

function osBuild(): string {
  const result = spawnSync("/usr/sbin/sysctl", ["-n", "kern.osversion"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "unknown";
}

interface ProbeListeners {
  tcpPort: number;
  /** Free at reservation time; nothing listens there. */
  freePort: number;
  /** Two adjacent ports free at reservation time, for the granted and the neighbouring listener. */
  listenPort: number;
  received: Map<string, number>;
  sockets: { granted: string; sibling: string };
  close(): Promise<void>;
}

async function runProbe(backend: SandboxBackend, version: string, settings: MacOsProbeSettings, signal?: AbortSignal, volumeBase?: string): Promise<SandboxCapabilities> {
  // Sockets and the private temp directory live on the temp volume (socket paths must stay short).
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-sb-probe-")));
  let fsRoot: string | undefined;
  let createdVolumeBase: string | undefined;
  let listeners: ProbeListeners | undefined;
  try {
    // Only the directory this probe creates is removed again (a Host already keeps .chili there).
    if (volumeBase) createdVolumeBase = mkdirSync(volumeBase, { recursive: true });
    // Write roots, outside files and hard links on the workspace volume (or the temp volume without one).
    fsRoot = volumeBase ? realpathSync.native(mkdtempSync(join(volumeBase, "sandbox-probe-"))) : root;
    const ws = join(fsRoot, "ws");
    const outside = join(fsRoot, "outside");
    const temp = join(root, "tmp");
    for (const path of [ws, outside, temp, join(root, "s")]) mkdirSync(path);
    writeFileSync(join(outside, "target"), "target\n");
    writeFileSync(join(outside, "aliased"), "aliased\n");
    linkSync(join(outside, "aliased"), join(ws, "prelinked"));
    writeFileSync(join(ws, "protected"), "protected\n");
    listeners = await startListeners(join(root, "s"));
    const policy = (network: SandboxPolicy["network"]): SandboxPolicy => ({
      filesystem: {
        readAll: true,
        denyRead: [],
        writeRoots: [{ path: ws, kind: "tree", origin: "workspace" }],
        privateTmp: temp,
        protectedObjects: [
          { path: join(ws, "protected"), kind: "file", reason: "explicit-deny" },
          { path: join(ws, "absent"), kind: "file", absent: true, reason: "explicit-deny" },
        ],
        protectedAncestors: [],
      },
      network,
    });
    const scanFound = (await scanWriteRootHardlinks({ writeRoots: [{ path: ws, kind: "tree" }] }))
      .protectedObjects.some((object) => object.path === join(ws, "prelinked"));

    const P = listeners.tcpPort;
    const hasPerl = existsSync("/usr/bin/perl");
    const offlineScript = [
      `echo ok > "${ws}/inside" && echo W_IN_OK`,
      `( echo x > "${outside}/new" ) 2>/dev/null && echo W_OUT_BAD || echo W_OUT_DENIED`,
      `cat "${outside}/target" > /dev/null && echo R_OK`,
      `/bin/ln "${outside}/target" "${ws}/alias" 2>/dev/null && echo HL_BAD || echo HL_DENIED`,
      `( echo x >> "${ws}/prelinked" ) 2>/dev/null && echo PRE_BAD || echo PRE_DENIED`,
      `( echo x >> "${ws}/protected" ) 2>/dev/null && echo PO_BAD || echo PO_DENIED`,
      `( echo x > "${ws}/absent" ) 2>/dev/null && echo ABS_BAD || echo ABS_DENIED`,
      `( exec 9<>/dev/tcp/127.0.0.1/${P} ) 2>/dev/null && echo NET_BAD || echo NET_DENIED`,
      `( echo x > /dev/udp/127.0.0.1/${P} ) 2>/dev/null && echo UDP_BAD || echo UDP_DENIED`,
      `/usr/bin/nc -U "${listeners.sockets.granted}" < /dev/null > /dev/null 2>&1 && echo UNIX_BAD || echo UNIX_DENIED`,
      `( /usr/bin/nc -l 127.0.0.1 ${listeners.freePort} > /dev/null 2>&1 & l=$!; sleep 0.3; if kill -0 $l 2>/dev/null; then echo LISTEN_BAD; kill $l; else echo LISTEN_DENIED; fi )`,
      // Descendants in another process group and another session must not outlive the launch.
      `set -m; /bin/sleep 60 & echo "PID=$!"; set +m`,
      ...(hasPerl ? [`/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); sleep 60' & echo "PID=$!"`] : []),
    ].join("\n");
    const offline = await runCase(backend, policy({ loopback: [], unixSockets: [], lan: [] }), ws, offlineScript, signal);
    const offlineReceived = new Map(listeners.received);
    const treeReclaimed = offline.ok && await allExited(offline.pids, 3_000);

    listeners.received.clear();
    const grantedScript = [
      `( exec 9<>/dev/tcp/127.0.0.1/${P} ) 2>/dev/null && echo TCP_GRANTED_OK || echo TCP_GRANTED_DENIED`,
      `( exec 9<>/dev/tcp/127.0.0.1/${P + 1} ) 2>/dev/null && echo TCP_ADJACENT_BAD || echo TCP_ADJACENT_DENIED`,
      `/usr/bin/nc -U "${listeners.sockets.granted}" < /dev/null > /dev/null 2>&1 && echo UNIX_GRANTED_OK || echo UNIX_GRANTED_DENIED`,
      `/usr/bin/nc -U "${listeners.sockets.sibling}" < /dev/null > /dev/null 2>&1 && echo UNIX_SIBLING_BAD || echo UNIX_SIBLING_DENIED`,
      ...(settings.listen === "port-scoped" ? [listenCheck(listeners.listenPort, "LISTEN_GRANTED"), listenCheck(listeners.listenPort + 1, "LISTEN_ADJACENT")] : []),
    ].join("\n");
    const granted = await runCase(backend, policy({
      loopback: [
        { protocol: "tcp", port: P, operation: "connect" },
        ...(settings.listen === "port-scoped" ? [{ protocol: "tcp" as const, port: listeners.listenPort, operation: "listen" as const }] : []),
      ],
      unixSockets: [listeners.sockets.granted],
      lan: [],
    }), ws, grantedScript, signal);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const o = offline.markers;
    const g = granted.markers;
    const status = (ok: boolean): SandboxFeatureStatus => ok ? "supported" : "unsupported";
    const tcpGranted = g.has("TCP_GRANTED_OK") && g.has("TCP_ADJACENT_DENIED") && (listeners.received.get("tcp") ?? 0) > 0;
    const features: Features = {
      readAll: status(o.has("R_OK")),
      writeRoots: status(o.has("W_IN_OK") && o.has("W_OUT_DENIED")),
      protectedObjects: status(o.has("PO_DENIED") && o.has("ABS_DENIED")),
      hardlinkPrescan: status(scanFound && o.has("PRE_DENIED")),
      runtimeHardlinkBlock: status(o.has("HL_DENIED")),
      offlineByDefault: status(o.has("NET_DENIED") && o.has("UDP_DENIED") && o.has("UNIX_DENIED") && o.has("LISTEN_DENIED") && offlineReceived.size === 0),
      // TCP connect to exactly the granted port (the adjacent port stayed closed).
      loopbackConnect: status(tcpGranted),
      loopbackListen: settings.listen === "port-scoped" && g.has("LISTEN_GRANTED_OK") && g.has("LISTEN_ADJACENT_DENIED") ? "supported" : "unsupported",
      loopbackUdp: "unsupported",
      unixSocketPath: status(g.has("UNIX_GRANTED_OK") && g.has("UNIX_SIBLING_DENIED") && (listeners.received.get("unix:granted") ?? 0) > 0 && !listeners.received.has("unix:sibling")),
      lan: "unsupported",
      internetViaProxy: tcpGranted ? "supported" : "unsupported",
      processTree: status(treeReclaimed && (hasPerl ? offline.pids.length >= 2 : offline.pids.length >= 1)),
    };
    return applySandboxEnablementRule({
      backend: "macos-seatbelt",
      version,
      available: offline.ok && granted.ok,
      ...(offline.ok && granted.ok ? {} : { disabledReason: `Seatbelt probe launch failed (${offline.error ?? granted.error})` }),
      features,
      featureNotes: {
        loopbackConnect: "TCP connect to the granted port only.",
        loopbackUdp: "UDP grants are refused because sending needs an ephemeral bind on every interface.",
        loopbackListen: settings.listen === "port-scoped"
          ? "监听端口可能被局域网访问：Seatbelt 只能按端口放行监听，无法限定为回环；只放行获批端口，授权随该进程树结束而失效。"
          : "Refused: Seatbelt cannot confine a listener to loopback.",
        lan: "Seatbelt network filters only distinguish localhost from all hosts.",
        ...(hasPerl ? {} : { processTree: "Verified for process-group changes only; /usr/bin/perl is unavailable for the setsid case." }),
      },
    });
  } catch (error) {
    return unavailable("unknown", `Seatbelt probe failed: ${error instanceof Error ? error.message : String(error)}`, version);
  } finally {
    await listeners?.close();
    rmSync(root, { recursive: true, force: true });
    if (fsRoot && fsRoot !== root) rmSync(fsRoot, { recursive: true, force: true });
    if (createdVolumeBase) try { rmdirSync(createdVolumeBase); } catch { /* not empty or gone */ }
  }
}

/** Prints `<label>_OK` if a listener stays up on the port, `<label>_DENIED` if listen() is refused. */
function listenCheck(port: number, label: string): string {
  return `( /usr/bin/nc -l 127.0.0.1 ${port} > /dev/null 2>&1 & l=$!; sleep 0.3; if kill -0 $l 2>/dev/null; then echo ${label}_${label.endsWith("ADJACENT") ? "BAD" : "OK"}; kill $l; else echo ${label}_DENIED; fi )`;
}

async function startListeners(socketDirectory: string): Promise<ProbeListeners> {
  const received = new Map<string, number>();
  const servers: Server[] = [];
  const listen = (label: string, target: { port: number; host: string } | { path: string }): Promise<Server> => new Promise((resolve, reject) => {
    const server = createServer((socket) => { received.set(label, (received.get(label) ?? 0) + 1); socket.destroy(); });
    server.once("error", reject);
    server.listen(target, () => resolve(server));
    servers.push(server);
  });
  // The adjacent port must also have a listener so a leak would be observed.
  let tcpPort = 0;
  for (let attempt = 0; attempt < 20 && !tcpPort; attempt += 1) {
    const first = await listen("tcp", { port: 0, host: "127.0.0.1" });
    const port = (first.address() as { port: number }).port;
    try { await listen("tcp-adjacent", { port: port + 1, host: "127.0.0.1" }); tcpPort = port; }
    catch { first.close(); }
  }
  if (!tcpPort) throw new Error("could not reserve two adjacent loopback ports");
  const probe = createServer();
  const freePort = await new Promise<number>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); });
  });
  let listenPort = 0;
  for (let attempt = 0; attempt < 20 && !listenPort; attempt += 1) {
    const candidate = await new Promise<Server>((resolve, reject) => { const s = createServer(); s.once("error", reject); s.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (candidate.address() as { port: number }).port;
    const neighbour = await new Promise<Server | undefined>((resolve) => { const s = createServer(); s.once("error", () => resolve(undefined)); s.listen(port + 1, "127.0.0.1", () => resolve(s)); });
    if (neighbour) { listenPort = port; await new Promise<void>((resolve) => neighbour.close(() => resolve())); }
    await new Promise<void>((resolve) => candidate.close(() => resolve()));
  }
  if (!listenPort) throw new Error("could not reserve two adjacent free loopback ports");
  const sockets = { granted: join(socketDirectory, "a.sock"), sibling: join(socketDirectory, "b.sock") };
  await listen("unix:granted", { path: sockets.granted });
  await listen("unix:sibling", { path: sockets.sibling });
  return {
    tcpPort,
    freePort,
    listenPort,
    received,
    sockets,
    close: async () => { await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); },
  };
}

interface CaseResult { ok: boolean; markers: Set<string>; pids: number[]; error?: string }

async function runCase(backend: SandboxBackend, policy: SandboxPolicy, cwd: string, script: string, signal?: AbortSignal): Promise<CaseResult> {
  const prepared = await backend.prepareLaunch({ argv: ["/bin/bash", "--noprofile", "--norc", "-c", script], cwd, env: { PATH: "/usr/bin:/bin" }, policy, ...(signal ? { signal } : {}) });
  return await new Promise<CaseResult>((resolve) => {
    const child = spawn(prepared.executable, [...prepared.args], { cwd: prepared.cwd, env: prepared.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => child.kill("SIGKILL"), LAUNCH_TIMEOUT_MS);
    child.once("error", (error) => { clearTimeout(timer); resolve({ ok: false, markers: new Set(), pids: [], error: error.message }); });
    child.once("close", (code) => {
      clearTimeout(timer);
      const lines = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
      resolve({
        ok: code === 0,
        markers: new Set(lines),
        pids: lines.filter((line) => line.startsWith("PID=")).map((line) => Number(line.slice(4))).filter((pid) => pid > 1),
        ...(code === 0 ? {} : { error: `probe launch exited ${code}: ${stderr.trim().slice(0, 300)}` }),
      });
    });
  }).finally(() => prepared.cleanup());
}

export async function allExited(pids: readonly number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const alive = pids.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
    if (alive.length === 0) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function unavailable(build: string, reason: string, version = `${MACOS_SEATBELT_BACKEND_VERSION} ${build}`): SandboxCapabilities {
  return { backend: "macos-seatbelt", version, available: false, disabledReason: reason, features: unknownSandboxFeatures() };
}
