import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultChiliHome } from "@chili/providers";
import { CHILI_CONTROL_PORT_POOL, CHILI_DEFAULT_RUNTIME_PORT, CHILI_RESERVED_PORTS_TEXT, chiliPoolPorts, chiliReservedPortKind, type ChiliPortPool } from "@chili/tools/reserved-ports";

/**
 * Loopback ports Chili itself listens on — runtime HTTP and control servers,
 * the desktop sidecar, remote control, managed egress proxies. A sandboxed
 * command granted `loopback connect` to one would borrow the Host's authority,
 * so the execution gate refuses such increments as not authorizable.
 *
 * The registry is shared across processes under `<CHILI_HOME>/run/host-ports/`:
 * every reservation is one file created atomically (`O_EXCL`), so writers never
 * read-modify-write shared state and need no lock. Readers drop entries whose
 * process has exited; a process removes its own entries on release and exit.
 */

// `chili serve` listens on 4777 unless told otherwise; it is Chili's even when idle (reserved-ports.ts).
export { CHILI_CONTROL_PORT_POOL, CHILI_DEFAULT_RUNTIME_PORT, chiliReservedPortKind };

/**
 * Binds a Chili listener on a control-pool port (design §5, N4): session loopback
 * never opens the pool, so commands cannot reach a server that starts after
 * them. `bind` throws when the port is busy; a full pool is a clear error.
 */
export function bindInControlPortPool<T>(bind: (port: number) => T, pool: ChiliPortPool = CHILI_CONTROL_PORT_POOL): T {
  const ports = chiliPoolPorts(pool);
  // Random start, then in order: concurrent servers rarely race for one port.
  const offset = Math.floor(Math.random() * ports.length);
  for (let index = 0; index < ports.length; index += 1) {
    try { return bind(ports[(offset + index) % ports.length]!); } catch (error) {
      // Only a busy port moves on; any other error (bad TLS options, …) is the caller's.
      if (!isBindFailure(error)) throw error;
    }
  }
  throw new Error(`No free port in Chili's control port pool ${pool.start}–${pool.start + pool.size - 1}: stop another Chili server, or pass an explicit port.`);
}

function isBindFailure(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  return code === "EADDRINUSE" || code === "EACCES" || (error instanceof Error && /Failed to bind|EADDRINUSE|address already in use/iu.test(error.message));
}

/** Shown when a user picks a listener port outside Chili's reserved ranges (design §5, N4). */
export function outOfPoolPortWarning(port: number): string | undefined {
  if (chiliReservedPortKind(port)) return undefined;
  return `Port ${port} is outside Chili's reserved ports (${CHILI_RESERVED_PORTS_TEXT}). Commands in a conversation with session loopback on that started before this server could connect to it; leave the port unset to use the control pool.`;
}

const local = new Map<number, number>();
const files = new Set<string>();
let exitHookInstalled = false;

export function hostPortRegistryDirectory(chiliHome = defaultChiliHome()): string {
  return join(chiliHome, "run", "host-ports");
}

export function reserveHostOwnedPort(port: number, options: { chiliHome?: string; purpose?: string } = {}): () => void {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return () => undefined;
  local.set(port, (local.get(port) ?? 0) + 1);
  let file: string | undefined;
  try {
    const directory = hostPortRegistryDirectory(options.chiliHome);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    file = join(directory, `${process.pid}-${port}-${crypto.randomUUID()}.json`);
    writeFileSync(file, JSON.stringify({ pid: process.pid, port, purpose: options.purpose ?? "runtime", createdAt: Date.now() }), { flag: "wx", mode: 0o600 });
    files.add(file);
    installExitHook();
  } catch {
    // Cross-process visibility is best effort; this process still refuses the port.
    file = undefined;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (local.get(port) ?? 1) - 1;
    if (count <= 0) local.delete(port);
    else local.set(port, count);
    if (file) {
      files.delete(file);
      try { rmSync(file, { force: true }); } catch { /* A stale entry is pruned once this process exits. */ }
    }
  };
}

/** Every Host-owned port visible to this process, including other live Chili processes. */
export function hostOwnedPorts(options: { chiliHome?: string } = {}): number[] {
  return registeredPorts(options, true);
}

/** Ports other Chili processes registered or a shut-down Host still holds; never this process's own reservations. */
export function foreignHostOwnedPorts(options: { chiliHome?: string } = {}): number[] {
  return registeredPorts(options, false);
}

function registeredPorts(options: { chiliHome?: string }, includeOwn: boolean): number[] {
  const ports = new Set<number>(includeOwn ? [CHILI_DEFAULT_RUNTIME_PORT, ...local.keys()] : []);
  const directory = hostPortRegistryDirectory(options.chiliHome);
  let names: string[] = [];
  try { names = readdirSync(directory); } catch { /* No other process registered a port. */ }
  for (const name of names) {
    // A hold outlives its Host: the port stays Chili's while any process group it names may be alive.
    const hold = /^hold-(\d+)-[0-9a-f-]+\.json$/.exec(name);
    if (hold) {
      if (holdIsLive(join(directory, name))) ports.add(Number(hold[1]));
      else { try { rmSync(join(directory, name), { force: true }); } catch { /* Another reader removed it. */ } }
      continue;
    }
    const match = /^(\d+)-(\d+)-[0-9a-f-]+\.json$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    const port = Number(match[2]);
    if (!includeOwn && pid === process.pid) continue;
    if (isAlive(pid)) ports.add(port);
    else {
      try { rmSync(join(directory, name), { force: true }); } catch { /* Another reader removed it. */ }
    }
  }
  return [...ports].sort((left, right) => left - right);
}

/**
 * Keeps ports registered after this process ends (round 6 §3): a Host that shut
 * down before the process trees that could reach them confirmed their end. The
 * hold lasts while any of `groups` (process group ids) may be alive; without
 * groups it lasts until the next Host start releases it (`releaseHostPortHolds`).
 */
export function holdHostOwnedPorts(ports: Iterable<number>, options: { chiliHome?: string; groups?: readonly number[] } = {}): void {
  const directory = hostPortRegistryDirectory(options.chiliHome);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const port of new Set(ports)) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
    writeFileSync(join(directory, `hold-${port}-${crypto.randomUUID()}.json`),
      JSON.stringify({ port, groups: [...new Set(options.groups ?? [])], heldBy: process.pid, createdAt: Date.now() }), { flag: "wx", mode: 0o600 });
  }
}

/** At Host start: drops holds whose process groups have all ended, and holds that name none. */
export function releaseHostPortHolds(options: { chiliHome?: string } = {}): void {
  const directory = hostPortRegistryDirectory(options.chiliHome);
  let names: string[] = [];
  try { names = readdirSync(directory); } catch { return; }
  for (const name of names) {
    if (!/^hold-\d+-[0-9a-f-]+\.json$/.test(name)) continue;
    const groups = holdGroups(join(directory, name));
    if (groups?.some(groupMayBeAlive)) continue;
    try { rmSync(join(directory, name), { force: true }); } catch { /* Another Host released it. */ }
  }
}

function holdGroups(path: string): number[] | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { groups?: unknown };
    return Array.isArray(parsed.groups) ? parsed.groups.filter((group): group is number => Number.isSafeInteger(group) && group > 0) : [];
  } catch { return undefined; }
}

function holdIsLive(path: string): boolean {
  const groups = holdGroups(path);
  // Unreadable: keep it. No groups: kept until a Host start releases it.
  return groups === undefined || groups.length === 0 || groups.some(groupMayBeAlive);
}

function groupMayBeAlive(group: number): boolean {
  try { process.kill(-group, 0); return true; } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

function isAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else; keep its ports reserved.
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const file of files) {
      try { rmSync(file, { force: true }); } catch { /* Pruned by the next reader. */ }
    }
  });
}
