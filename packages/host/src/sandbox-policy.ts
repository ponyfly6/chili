import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AGENT_METADATA_DIRECTORIES,
  canonicalAbsoluteResourcePath,
  parsePermissionTargets,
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
}

/**
 * Compiles the effective filesystem and network authority of one approved
 * plan (design §2.1): writes = (workspace ∪ private tmp ∪ Git working data ∪
 * Δ.write) ∩ D.write − X.write − protected objects; network = Δ.network only.
 *
 * Git topology here is the interim subset: an ordinary `.git` directory inside
 * the workspace. Linked worktrees, submodules and effective hooksPath belong
 * to the shared Git topology resolver (files workstream).
 */
export async function compileSandboxPolicy(input: CompileSandboxPolicyInput): Promise<SandboxPolicy> {
  const workspace = input.workspaceRoot;
  const approved = input.approved;
  const scoped = input.executionPolicy?.writeScope !== undefined && !input.executionPolicy.writeScope.includes("*");
  const writeRoots: SandboxWriteTarget[] = [];
  if (input.readOnly) {
    // No workspace or Git writes; approved increments still apply below.
  } else if (scoped) {
    for (const scope of input.executionPolicy!.writeScope!) {
      if (scope === "." || scope === "/") { writeRoots.push({ path: workspace, kind: "tree" }); continue; }
      if (/[?*[\]{}]/u.test(scope)) throw new Error(`Shell write scope must name a concrete path: ${scope}`);
      const path = await canonicalAbsoluteResourcePath(workspace, scope);
      if (!inside(workspace, path)) throw new Error(`Shell write scope must stay inside its workspace: ${scope}`);
      writeRoots.push({ path, kind: "tree" });
    }
  } else {
    writeRoots.push({ path: workspace, kind: "tree" });
  }
  const gitPath = join(workspace, ".git");
  const gitInfo = await lstat(gitPath).catch(() => undefined);
  const protectedObjects: SandboxProtectedObject[] = [];
  const protectedAncestors = new Set<string>([workspace]);
  if (gitInfo?.isDirectory() && !scoped && !input.readOnly && !(input.resourceDenials?.readPaths.length)) {
    // Ordinary Git working data: index, objects, refs, logs, HEAD, stash.
    writeRoots.push({ path: gitPath, kind: "tree" });
    protectedAncestors.add(gitPath);
    for (const name of ["config", "config.lock", "config.worktree", "config.worktree.lock"]) {
      protectedObjects.push(await protectedObject(join(gitPath, name), "file", "git-control"));
    }
    protectedObjects.push(await protectedObject(join(gitPath, "hooks"), "tree", "git-hooks"));
    for (const hooks of await configuredHooksPaths(gitPath, workspace)) {
      protectedObjects.push(await protectedObject(hooks, "tree", "git-hooks"));
    }
  } else if (gitInfo?.isFile()) {
    protectedObjects.push(await protectedObject(gitPath, "file", "git-pointer"));
  }
  for (const name of AGENT_METADATA_DIRECTORIES) {
    protectedObjects.push(await protectedObject(join(workspace, name), "tree", "agent-metadata"));
  }
  for (const path of [...(input.resourceDenials?.writePaths ?? []), ...(input.resourceDenials?.readPaths ?? [])]) {
    protectedObjects.push(await protectedObject(path, "tree", "explicit-deny"));
  }
  for (const target of approved.write) writeRoots.push({ path: target.path, kind: target.kind });
  for (const object of protectedObjects) {
    for (let ancestor = dirname(object.path); inside(workspace, ancestor) && ancestor !== workspace; ancestor = dirname(ancestor)) {
      protectedAncestors.add(ancestor);
    }
  }
  return {
    filesystem: {
      readAll: true,
      denyRead: [...new Set(input.resourceDenials?.readPaths ?? [])],
      writeRoots: dedupeRoots(writeRoots),
      ...(input.privateTmp ? { privateTmp: input.privateTmp } : {}),
      protectedObjects: dedupeObjects(protectedObjects),
      protectedAncestors: [...protectedAncestors].sort(),
    },
    network: {
      loopback: approved.network.flatMap((target) => target.kind === "loopback"
        ? [{ protocol: target.protocol, port: target.port, operation: target.operation }] : []),
      unixSockets: approved.network.flatMap((target) => target.kind === "unix_socket" ? [target.path] : []),
      lan: approved.network.flatMap((target) => target.kind === "lan"
        ? [{ address: target.address, protocol: target.protocol, port: target.port, operation: target.operation }] : []),
    },
  };
}

/**
 * Local MCP stdio servers in the restricted modes (design §7.2): the workspace
 * baseline plus only the targets the user confirmed in the server's
 * `permissions` declaration. A narrowly delegated actor gets no increments.
 */
export async function compileMcpSandboxPolicy(
  session: { restrictedDelegation?: boolean }, targets: PermissionTargets, workspace: string, signal: AbortSignal,
): Promise<SandboxPolicy> {
  signal.throwIfAborted();
  const parsed = parsePermissionTargets(targets);
  if (!parsed.ok) throw new Error(`MCP server permissions are invalid: ${parsed.message}`);
  if (session.restrictedDelegation && parsed.value.network.length + parsed.value.write.length > 0) {
    throw new Error("A delegated Agent cannot start an MCP server that declares extra permissions.");
  }
  if (parsed.value.network.some((target) => target.kind === "internet" || target.kind === "lan")) {
    throw new Error("MCP servers cannot be granted internet or LAN access by this sandbox yet.");
  }
  const write = await Promise.all(parsed.value.write.map(async (target) => ({ ...target, path: await canonicalAbsoluteResourcePath("/", target.path) })));
  return compileSandboxPolicy({ approved: { network: parsed.value.network, write }, workspaceRoot: await realpath(workspace) });
}

/** Re-resolves approved write targets right before launch; a replaced target invalidates the approval. */
export async function assertApprovedWriteTargetsCurrent(grant: ExecutionGrant): Promise<void> {
  for (const target of grant.approved.write) {
    const current = await canonicalAbsoluteResourcePath("/", target.path);
    if (current !== target.path) {
      throw new Error(`Approved write target changed after approval (${target.path} now resolves to ${current}); request the call again.`);
    }
  }
}

async function protectedObject(path: string, kind: "file" | "tree", reason: SandboxProtectedObject["reason"]): Promise<SandboxProtectedObject> {
  const exists = await lstat(path).then(() => true, () => false);
  return { path, kind, reason, ...(exists ? {} : { absent: true }) };
}

/** Local `core.hooksPath` values inside the workspace (for example `.husky/`). */
async function configuredHooksPaths(gitPath: string, workspace: string): Promise<string[]> {
  let text: string;
  try { text = await readFile(join(gitPath, "config"), "utf8"); } catch { return []; }
  const paths: string[] = [];
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header?.[1]) { section = header[1].trim().toLowerCase(); continue; }
    const entry = /^\s*hookspath\s*=\s*(.+?)\s*$/i.exec(line);
    if (section === "core" && entry?.[1]) {
      const value = entry[1].replace(/^"(.*)"$/, "$1");
      const absolute = resolve(workspace, value);
      const canonical = await realpath(absolute).catch(() => absolute);
      paths.push(canonical);
    }
  }
  return paths;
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
    if (!existing || object.kind === "tree") map.set(object.path, object);
  }
  return [...map.values()];
}

function inside(root: string, path: string): boolean {
  const local = relative(root, path);
  return local === "" || (!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
}
