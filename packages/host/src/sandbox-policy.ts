import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import {
  canonicalAbsoluteResourcePath,
  chiliHomeProtectedObjects,
  chiliOwnedPortRefusal,
  protectedStateRefusal,
  delegatedTargetsRefusal,
  objectIdentity,
  sameObjectIdentity,
  isNarrowReadDelegation,
  isNarrowWriteDelegation,
  parsePermissionTargets,
  type ExecutionDelegation,
  resolveGitTopology,
  SandboxLaunchRefusedError,
  type ExecutionGrant,
  type PermissionTargets,
  type SandboxPolicy,
  type SandboxProtectedObject,
  type SandboxWriteTarget,
  type ToolAccessPolicy,
  type ToolResourceDenials,
} from "@chili/tools";

export interface CompileSandboxPolicyInput {
  /** Approved increments Δ (from the permit, or a user-confirmed MCP server declaration). */
  approved: PermissionTargets;
  /** Canonical workspace root of the session. */
  workspaceRoot: string;
  /** Host-created private temp directory owned by this process tree; the backend creates one when omitted. */
  privateTmp?: string;
  executionPolicy?: ToolAccessPolicy;
  resourceDenials?: ToolResourceDenials;
  /** Scheduling promised a read-only command: only the private temp directory is writable. */
  readOnly?: boolean;
  /**
   * The managed egress lease serving this launch's `internet` and `lan`
   * increments (design §5.1). The sandbox may then reach only this proxy port;
   * LAN targets are enforced by the proxy, not by the backend.
   */
  egressProxy?: { port: number; leaseId: string; mode?: "internet" | "lan"; lanTargets?: readonly string[] };
  /**
   * Chili's own state (`CHILI_HOME`: settings, store, `run/` leases and ports).
   * Always protected, like `.chili`: no launch or approval may change it, even
   * when it lies inside a write root.
   */
  hostState?: readonly string[];
  /**
   * `CHILI_HOME` itself (preferred over `hostState`): its protection depends on the write roots.
   * Inside one, the whole tree except `memory/` is protected (`chiliHomeProtectedObjects`).
   */
  chiliHome?: string;
  /** Session loopback (design §5, N4) for this launch, already scoped to the backend. */
  sessionLoopback?: { connect: boolean; listen: boolean; excludePorts: readonly number[] };
}

/**
 * Chili's own state under `CHILI_HOME` (settings, credentials, the store, `run/`
 * leases and ports): the list the direct file tools enforce too
 * (`chiliHomeProtectedObjects`), every top-level entry except Memory plus the
 * known names even before they exist.
 */
export function chiliStatePaths(chiliHome: string): string[] {
  return chiliHomeProtectedObjects(chiliHome).map((object) => object.path);
}

/**
 * Compiles the effective filesystem and network authority of one approved
 * plan (design §2.1): writes = (workspace ∪ private tmp ∪ verified Git working
 * data ∪ Δ.write) ∩ D.write − X.write − protected objects; network = Δ.network.
 * Git working data, control objects (config, hooks, pointers) and agent
 * metadata come from the shared Git topology resolver (design §4.1).
 */
export async function compileSandboxPolicy(input: CompileSandboxPolicyInput): Promise<SandboxPolicy> {
  const workspace = input.workspaceRoot;
  const approved = input.approved;
  const topology = await resolveGitTopology({ workspace });
  if (!topology.ok) {
    const fatal = topology.diagnostics.find((diagnostic) => diagnostic.severity === "fatal");
    throw new SandboxLaunchRefusedError("backend_unavailable", `Cannot verify this workspace's Git boundary, so restricted Bash cannot start: ${fatal?.message ?? "unknown topology error"}`);
  }
  const scoped = input.executionPolicy?.writeScope !== undefined && !input.executionPolicy.writeScope.includes("*");
  const writeRoots: SandboxWriteTarget[] = [];
  if (input.readOnly) {
    // No workspace or Git writes; approved increments still apply below.
  } else if (scoped) {
    for (const scope of input.executionPolicy!.writeScope!) {
      if (scope === "." || scope === "/") { writeRoots.push({ path: workspace, kind: "tree", origin: "workspace" }); continue; }
      if (/[?*[\]{}]/u.test(scope)) throw new Error(`Shell write scope must name a concrete path: ${scope}`);
      const path = await canonicalAbsoluteResourcePath(workspace, scope);
      if (!inside(workspace, path)) throw new Error(`Shell write scope must stay inside its workspace: ${scope}`);
      writeRoots.push({ path, kind: "tree", origin: "workspace" });
    }
  } else {
    writeRoots.push({ path: workspace, kind: "tree", origin: "workspace" });
    // Verified Git working data (index, objects, refs, logs, stash), also for linked worktrees.
    if (!input.resourceDenials?.readPaths.length) {
      for (const root of topology.writeRoots) writeRoots.push({ ...root, origin: "git" });
    }
  }
  // Approving an exact Git control or metadata object opens that object (and, for a file Git
  // rewrites through `<file>.lock` plus a rename, its lock companion) and nothing else (design
  // §4.1, G2/G3). Explicit denies and alias protections are never lifted by an approval.
  const topologyPaths = new Set(topology.protectedObjects.map((object) => `${object.kind}:${object.path}`));
  const opened = new Set<string>();
  const lockCompanions: string[] = [];
  for (const target of approved.write) {
    opened.add(`${target.kind}:${target.path}`);
    if (target.kind === "file" && topologyPaths.has(`file:${target.path}`) && topologyPaths.has(`file:${target.path}.lock`)) {
      opened.add(`file:${target.path}.lock`);
      lockCompanions.push(`${target.path}.lock`);
    }
  }
  // Agent metadata (`.chili`, `.agents`, `.codex`) is never opened by an approval either (design §4.1).
  const protectedObjects: SandboxProtectedObject[] = topology.protectedObjects.filter((object) =>
    object.reason === "hardlink-alias" || object.reason === "explicit-deny" || object.reason === "agent-metadata"
    || !opened.has(`${object.kind}:${object.path}`));
  for (const path of [...(input.resourceDenials?.writePaths ?? []), ...(input.resourceDenials?.readPaths ?? [])]) {
    protectedObjects.push({ path, kind: "tree", reason: "explicit-deny" });
  }
  // Chili's state: a grant root that covers it never removes its protection; the backend applies these
  // after every grant. (Agent metadata outside the workspace is ordinary: an approval may open it.)
  const treeRoots = [...writeRoots, ...approved.write].filter((root) => root.kind === "tree").map((root) => root.path);
  if (input.chiliHome) {
    for (const object of chiliHomeProtectedObjects(input.chiliHome, { writeRoots: treeRoots })) {
      protectedObjects.push(object);
      // An exception (memory/) inside a write root is a write root of its own, so a backend that
      // makes the whole tree read-only (Linux) mounts it writable again over that tree.
      for (const kept of object.except ?? []) {
        // Not when the workspace's own metadata (a whole protected tree) also covers it.
        const whole = topology.protectedObjects.some((other) => other.kind === "tree" && inside(other.path, kept));
        if (!whole && existsSync(kept) && treeRoots.some((root) => inside(root, kept))) writeRoots.push({ path: kept, kind: "tree", origin: "workspace" });
      }
    }
  } else {
    for (const path of input.hostState ?? []) {
      const canonical = await canonicalAbsoluteResourcePath("/", path);
      protectedObjects.push({ path: canonical, kind: "tree", reason: "agent-metadata", ...(existsSync(canonical) ? {} : { absent: true }) });
    }
  }
  // Per-command increments outside the shared roots; the backend isolates their inodes.
  // The approval's object identity travels with the root so the backend can refuse a replaced object.
  for (const target of approved.write) {
    writeRoots.push({ path: target.path, kind: target.kind, origin: "grant", ...(target.identity ? { identity: target.identity } : {}) });
  }
  for (const path of lockCompanions) writeRoots.push({ path, kind: "file", origin: "grant" });
  // A write root inside a protected object would reopen it where a nested mount overrides a read-only
  // parent (Linux): every such root, delegated or approved, is dropped here; the execution gate already
  // refused an explicit request for it as not authorizable (`protectedWriteTargetRefusal`). Only an
  // exception of its tree (memory/) and an exactly approved Git control object, which is no longer
  // protected, stay (round 6 §2).
  // Verified Git working data (index, refs, … of this worktree) is the topology's own carve-out and stays.
  const kept = writeRoots.filter((root) => root.origin === "git" || !protectedContainer(protectedObjects, root.path));
  return {
    filesystem: {
      readAll: true,
      denyRead: [...new Set(input.resourceDenials?.readPaths ?? [])],
      writeRoots: dedupeRoots(kept),
      ...(input.privateTmp ? { privateTmp: input.privateTmp } : {}),
      protectedObjects: dedupeObjects(protectedObjects),
      protectedAncestors: [...new Set([workspace, ...topology.protectedAncestors])].sort(),
    },
    network: {
      loopback: approved.network.flatMap((target) => target.kind === "loopback"
        ? [{ protocol: target.protocol, port: target.port, operation: target.operation }] : []),
      unixSockets: approved.network.flatMap((target) => target.kind === "unix_socket" ? [target.path] : []),
      lan: input.egressProxy ? [] : approved.network.flatMap((target) => target.kind === "lan"
        ? [{ address: target.address, protocol: target.protocol, port: target.port, operation: target.operation }] : []),
      ...(input.egressProxy ? { egressProxy: { ...input.egressProxy } } : {}),
      ...(input.sessionLoopback ? { sessionLoopback: { ...input.sessionLoopback, excludePorts: [...input.sessionLoopback.excludePorts] } } : {}),
    },
  };
}

/**
 * What an MCP server's `permissions` may never declare (design §5, §7.2): a loopback
 * port in Chili's reserved ranges or registered as Chili's own, or a write into
 * Chili's state or the workspace's agent metadata. Checked when the user confirms
 * the server and again at every launch. Write paths must be canonical and absolute.
 */
export function mcpPermissionLimitsRefusal(targets: PermissionTargets,
  options: { hostOwnedPorts?: Iterable<number>; hostState?: readonly string[]; chiliHome?: string; workspace?: string } = {}): string | undefined {
  const owned = new Set(options.hostOwnedPorts ?? []);
  for (const target of targets.network) {
    if (target.kind !== "loopback") continue;
    const refusal = chiliOwnedPortRefusal(target.port, owned);
    if (refusal) return `This MCP server declares loopback port ${target.port}, which it cannot be granted: ${refusal} Use a different port.`;
  }
  // With CHILI_HOME the whole tree except memory/ (chiliHomeProtectedObjects); a bare path list is the fallback.
  const state = options.chiliHome ? undefined : options.hostState?.map((path) => ({ path, kind: "tree" as const, reason: "agent-metadata" as const }));
  for (const target of targets.write) {
    const refusal = protectedStateRefusal(target.path, { ...(options.chiliHome ? { chiliHome: options.chiliHome } : {}), ...(state ? { state } : {}),
      ...(options.workspace ? { workspace: options.workspace } : {}) });
    if (refusal) return `This MCP server declares a write to ${target.path}, which is ${refusal}; no approval can open it.`;
  }
  return undefined;
}

/**
 * Local MCP stdio servers in the restricted modes (design §7.2): the workspace
 * baseline plus only the targets the user confirmed in the server's
 * `permissions` declaration. A narrowly delegated actor gets no increments.
 */
export async function compileMcpSandboxPolicy(
  session: { restrictedDelegation?: boolean }, targets: PermissionTargets, workspace: string, signal: AbortSignal,
  /** The starting actor's delegation caps `D`; a child's server is bound by them, not by the root's. */
  delegation?: ExecutionDelegation,
  options: { hostOwnedPorts?: Iterable<number>; hostState?: readonly string[]; chiliHome?: string;
    egressProxy?: { port: number; leaseId: string; mode?: "internet" | "lan"; lanTargets?: readonly string[] } } = {},
): Promise<SandboxPolicy> {
  signal.throwIfAborted();
  const parsed = parsePermissionTargets(targets);
  if (!parsed.ok) throw new Error(`MCP server permissions are invalid: ${parsed.message}`);
  if (isNarrowReadDelegation(delegation)) {
    throw new Error("A delegated Agent with a limited read scope cannot start a local MCP server: the sandbox cannot confine its reads.");
  }
  const workspaceRoot = await realpath(workspace);
  // Canonicalize first (symlinks resolved), then check the delegation against the real targets.
  const canonicalWrites = await Promise.all(parsed.value.write.map(async (target) => ({ ...target, path: await canonicalAbsoluteResourcePath("/", target.path) })));
  const refusal = delegatedTargetsRefusal({ network: parsed.value.network, write: canonicalWrites }, delegation, workspaceRoot);
  if (refusal) throw new Error(`This MCP server's declared permissions exceed the Agent's delegation: ${refusal}`);
  if (session.restrictedDelegation && !delegation && parsed.value.network.length + parsed.value.write.length > 0) {
    throw new Error("A delegated Agent cannot start an MCP server that declares extra permissions.");
  }
  // Internet and LAN targets are served by the managed egress lease the caller opened for this server.
  if (parsed.value.network.some((target) => target.kind === "internet" || target.kind === "lan") && !options.egressProxy) {
    throw new Error("This MCP server declares internet or LAN access, which needs Chili's managed egress proxy; it is not running.");
  }
  // Chili's own listeners and reserved ranges, agent metadata and Chili's state are never an MCP target.
  const limited = mcpPermissionLimitsRefusal({ network: parsed.value.network, write: canonicalWrites },
    { hostOwnedPorts: options.hostOwnedPorts ?? [], ...(options.hostState ? { hostState: options.hostState } : {}),
      ...(options.chiliHome ? { chiliHome: options.chiliHome } : {}), workspace: workspaceRoot });
  if (limited) throw new Error(limited);
  const write = canonicalWrites;
  return compileSandboxPolicy({ approved: { network: parsed.value.network, write }, workspaceRoot,
    ...(options.hostState ? { hostState: options.hostState } : {}),
    ...(options.chiliHome ? { chiliHome: options.chiliHome } : {}),
    ...(options.egressProxy ? { egressProxy: options.egressProxy } : {}),
    ...(isNarrowWriteDelegation(delegation) ? { executionPolicy: { writeScope: [...delegation!.writeScope!], executeScope: ["*"] } } : {}) });
}

/** Re-resolves approved write targets right before launch; a replaced target invalidates the approval. */
export async function assertApprovedWriteTargetsCurrent(grant: ExecutionGrant): Promise<void> {
  for (const target of grant.approved.write) {
    const current = await canonicalAbsoluteResourcePath("/", target.path);
    if (current !== target.path) {
      throw new Error(`Approved write target changed after approval (${target.path} now resolves to ${current}); request the call again.`);
    }
    // The approval follows the object, not the name: a replaced or recreated object is a new request.
    if (target.identity && !sameObjectIdentity(target.identity, await objectIdentity(target.path))) {
      throw new Error(`Approved write target ${target.path} was replaced after approval; request the call again.`);
    }
  }
}

function dedupeRoots(roots: readonly SandboxWriteTarget[]): SandboxWriteTarget[] {
  const map = new Map<string, SandboxWriteTarget>();
  for (const root of roots) {
    const existing = map.get(root.path);
    if (!existing || root.kind === "tree") map.set(root.path, root);
  }
  return [...map.values()];
}

function dedupeObjects(objects: readonly SandboxProtectedObject[]): SandboxProtectedObject[] {
  const map = new Map<string, SandboxProtectedObject>();
  for (const object of objects) {
    const existing = map.get(object.path);
    // The stricter object wins: a tree over a file, and a tree without exceptions over one with them
    // (the workspace's own `.chili` stays whole even when it is also CHILI_HOME).
    if (!existing || (object.kind === "tree" && (existing.kind !== "tree" || !object.except?.length))) map.set(object.path, object);
  }
  return [...map.values()];
}

/** The protected object that contains `path` (a tree, or the very file), unless an exception of its tree keeps it. */
function protectedContainer(objects: readonly SandboxProtectedObject[], path: string): SandboxProtectedObject | undefined {
  return objects.find((object) => (object.kind === "tree" ? inside(object.path, path) : object.path === path)
    && !object.except?.some((kept) => inside(kept, path)));
}

/**
 * Why an explicitly requested write lies inside a protected object, or `undefined`
 * (round 6 §2): agent metadata at the workspace root, CHILI_HOME, Git control
 * objects. An exactly approved Git control object itself is not protected any more
 * (the topology's own exact-object rule), and CHILI_HOME's memory/ stays open.
 */
export async function protectedWriteTargetRefusal(workspaceRoot: string, writes: readonly { path: string; kind: "file" | "tree" }[],
  chiliHome?: string): Promise<string | undefined> {
  if (!writes.length) return undefined;
  const topology = await resolveGitTopology({ workspace: workspaceRoot });
  // An unverifiable boundary refuses the launch itself (compileSandboxPolicy).
  if (!topology.ok) return undefined;
  const approved = new Set(writes.map((target) => `${target.kind}:${target.path}`));
  const objects = [
    ...topology.protectedObjects.filter((object) => object.reason === "hardlink-alias" || object.reason === "explicit-deny"
      || object.reason === "agent-metadata" || !approved.has(`${object.kind}:${object.path}`)
        && !(object.kind === "file" && object.path.endsWith(".lock") && approved.has(`file:${object.path.slice(0, -".lock".length)}`))),
    ...(chiliHome ? chiliHomeProtectedObjects(chiliHome) : []),
  ];
  for (const target of writes) {
    const shield = protectedContainer(objects, target.path);
    if (shield) return `The write ${target.path} lies inside the protected ${shield.path} (${shield.reason}); no approval can open it.`;
  }
  return undefined;
}

function inside(root: string, path: string): boolean {
  const local = relative(root, path);
  return local === "" || (!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
}

/** Shown on cards and to the reviewer next to a Git config write increment (design §4.1). */
export const GIT_CONFIG_GRANT_NOTE = "允许修改 Git 配置，这可能改变钩子或包含文件的位置";

/**
 * Git config keys that move hooks, include other files or run programs. A
 * process holding a config increment may change them; the next launches are
 * protected by the new topology, and the change is reported (design §4.1).
 */
const DANGEROUS_GIT_KEY = /^(?:core\.(?:hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy|worktree|attributesfile|excludesfile)|include\.path|includeif\..+\.path|diff\.external|diff\..+\.(?:textconv|command)|merge\..+\.driver|filter\..+\.(?:clean|smudge|process)|credential\.(?:.+\.)?helper|gpg\.(?:.+\.)?program|sequence\.editor|interactive\.difffilter|uploadpack\.packobjectshook|alias\..+)$/i;

/** Approved write targets that are Git configuration files of this workspace's repositories. */
export async function gitConfigWriteTargets(workspace: string, writes: readonly SandboxWriteTarget[]): Promise<string[]> {
  if (!writes.length) return [];
  const topology = await resolveGitTopology({ workspace });
  const configs = new Set(topology.protectedObjects
    .filter((object) => object.reason === "git-control" && object.kind === "file" && !object.path.endsWith(".lock"))
    .map((object) => object.path));
  return writes.filter((target) => target.kind === "file" && configs.has(target.path)).map((target) => target.path);
}

/** Values of the dangerous keys Git would see now, per repository, in Git's order. */
export async function dangerousGitConfig(workspace: string): Promise<Map<string, string>> {
  const topology = await resolveGitTopology({ workspace });
  const values = new Map<string, string[]>();
  for (const repository of topology.repositories) {
    for (const entry of repository.config.entries) {
      if (!DANGEROUS_GIT_KEY.test(entry.key)) continue;
      const list = values.get(entry.key) ?? [];
      list.push(entry.value ?? "(true)");
      values.set(entry.key, list);
    }
  }
  return new Map([...values].map(([key, list]) => [key, JSON.stringify(list)]));
}

/** Keys whose effective values differ (added, removed or changed), sorted. */
export function gitConfigChanges(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key)).sort();
}