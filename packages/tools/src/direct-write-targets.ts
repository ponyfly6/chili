import type { Stats } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { ToolResourceError } from "./errors.js";
import { findProtectedMatch, resolveGitTopology, type GitTopology, type GitTopologyDiagnostic, type ResolveGitTopologyOptions } from "./git-topology/index.js";
import { isNetworkPath, isUncPath } from "./network-path.js";
import type { SandboxProtectedObject, SandboxWriteTarget } from "./sandbox/contract.js";
import type { ChiliToolExecutionContext } from "./types.js";

/**
 * Direct file tools (write/edit/apply_patch) compute every path a call touches
 * before any side effect (design §3.2): the role, a classification, and an
 * object identity the execution plan and approval card can bind to.
 */
export type DirectWriteRole = "create" | "overwrite" | "update" | "delete" | "move-source" | "move-destination";

export interface DirectWriteRequest {
  /** Workspace-relative or absolute path, as prepared by the tool. */
  path: string;
  role: DirectWriteRole;
}

/** §2.1: existing objects record volume and file ID; pending ones the nearest real parent plus remaining components. */
export type FileObjectIdentity =
  | { state: "existing"; dev: number; ino: number; nlink: number; type: "file" | "directory" | "symlink" | "other" }
  | { state: "pending"; parent: { path: string; dev: number; ino: number }; remaining: string[] };

export type DirectWriteClassification = "workspace" | "outside-workspace" | "protected";

export interface ClassifiedDirectWrite {
  role: DirectWriteRole;
  requestedPath: string;
  /** `resolve(workspace, requestedPath)` before following symlinks. */
  logicalPath: string;
  /** Where the write lands: the real path, or the real parent plus missing components. */
  canonicalPath: string;
  /** Workspace-relative POSIX path inside the workspace, the canonical absolute path outside it. */
  displayPath: string;
  classification: DirectWriteClassification;
  protection?: { reason: SandboxProtectedObject["reason"]; object: string; via: "path" | "ancestor" | "identity" };
  identity: FileObjectIdentity;
  /** Network mount or UNC path; carries a network effect and is not writable in this release. */
  networkPath?: boolean;
}

export interface DirectWritePlan {
  /** Canonical workspace root. */
  workspace: string;
  targets: ClassifiedDirectWrite[];
  /** Git topology version the classification was computed against (§2 `version`). */
  gitVersion: string;
  diagnostics: GitTopologyDiagnostic[];
  /** False when the Git boundary could not be proven; every write must then be refused. */
  boundaryVerified: boolean;
}

/** Host-provided authority for one direct-tool call, compiled from its execution plan. */
export interface DirectWriteAuthority {
  /** Full access: Chili's sandbox is off for this call (design §1). */
  unrestricted?: boolean;
  /** Approved write increments Δ.write for this call; canonical absolute paths. */
  approvedWrites?: readonly ApprovedDirectWrite[];
}

export interface ApprovedDirectWrite extends SandboxWriteTarget {
  /** When present, the object must still have this identity. */
  identity?: FileObjectIdentity;
}

export interface ClassifyDirectWritesOptions {
  topology?: GitTopology;
  topologyOptions?: Omit<ResolveGitTopologyOptions, "workspace">;
  /**
   * Chili's own state under `CHILI_HOME` (`chiliHomeProtectedObjects`): the same
   * list the OS sandbox enforces, protected wherever it lies.
   */
  protectedState?: readonly SandboxProtectedObject[];
}

export async function classifyDirectWriteTargets(
  workspaceInput: string,
  requests: readonly DirectWriteRequest[],
  options: ClassifyDirectWritesOptions = {},
): Promise<DirectWritePlan> {
  const resolved = options.topology ?? await resolveGitTopology({ workspace: workspaceInput, ...options.topologyOptions });
  const topology = options.protectedState?.length
    ? { ...resolved, protectedObjects: [...resolved.protectedObjects, ...options.protectedState] } : resolved;
  const workspace = topology.workspace;
  const targets: ClassifiedDirectWrite[] = [];
  for (const request of requests) {
    targets.push(await classifyOne(workspaceInput, workspace, topology, request));
  }
  return {
    workspace,
    targets,
    gitVersion: topology.version,
    diagnostics: topology.diagnostics,
    boundaryVerified: topology.ok,
  };
}

async function classifyOne(
  workspaceInput: string,
  workspace: string,
  topology: GitTopology,
  request: DirectWriteRequest,
): Promise<ClassifiedDirectWrite> {
  const logicalPath = resolve(workspaceInput, request.path);
  const resolved = await resolveTarget(logicalPath);
  const caseInsensitive = topology.caseInsensitive;
  const identityKey = resolved.identity.state === "existing" && resolved.identity.type === "file"
    ? `${resolved.identity.dev}:${resolved.identity.ino}` : undefined;
  const match = findProtectedMatch(topology, {
    paths: [...new Set([logicalPath, resolve(workspace, relative(resolve(workspaceInput), logicalPath)), resolved.canonicalPath, ...resolved.aliases])],
    ...(identityKey ? { identity: identityKey } : {}),
  });
  const inside = isSameOrInside(workspace, resolved.canonicalPath, caseInsensitive);
  const networkPath = isUncPath(request.path) || await isNetworkPath(resolved.canonicalPath);
  return {
    role: request.role,
    requestedPath: request.path,
    logicalPath,
    canonicalPath: resolved.canonicalPath,
    displayPath: inside ? toPosix(relative(workspace, resolved.canonicalPath)) || "." : resolved.canonicalPath,
    classification: match ? "protected" : inside ? "workspace" : "outside-workspace",
    ...(match ? { protection: { reason: match.object.reason, object: match.object.path, via: match.via } } : {}),
    identity: resolved.identity,
    ...(networkPath ? { networkPath: true } : {}),
  };
}

interface ResolvedTarget {
  canonicalPath: string;
  identity: FileObjectIdentity;
  /** Where dangling symbolic links along the path would lead. */
  aliases: string[];
}

async function resolveTarget(logicalPath: string): Promise<ResolvedTarget> {
  try {
    const canonicalPath = await realpath(logicalPath);
    return { canonicalPath, identity: existingIdentity(await lstat(canonicalPath)), aliases: [] };
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const remaining: string[] = [];
  const aliases: string[] = [];
  let current = logicalPath;
  while (true) {
    const parent = dirname(current);
    remaining.unshift(basename(current));
    if (parent === current) throw new ToolResourceError(`Cannot resolve a real parent directory for ${logicalPath}`);
    const entry = await lstat(current).catch((error) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (entry?.isSymbolicLink()) aliases.push(await followDangling(current, remaining.slice(1)));
    try {
      const real = await realpath(parent);
      const info = await lstat(real);
      return {
        canonicalPath: resolve(real, ...remaining),
        identity: { state: "pending", parent: { path: real, dev: info.dev, ino: info.ino }, remaining },
        aliases,
      };
    } catch (error) {
      if (!isMissing(error)) throw error;
      current = parent;
    }
  }
}

async function followDangling(path: string, rest: readonly string[]): Promise<string> {
  let current = path;
  for (let hops = 0; hops < 40; hops += 1) {
    const info = await lstat(current).catch((error) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (!info?.isSymbolicLink()) return resolve(current, ...rest);
    current = resolve(dirname(current), await readlink(current));
  }
  throw new ToolResourceError(`Too many symbolic links resolving ${path}`);
}

function existingIdentity(info: Stats): FileObjectIdentity {
  const type = info.isFile() ? "file" : info.isDirectory() ? "directory" : info.isSymbolicLink() ? "symlink" : "other";
  return { state: "existing", dev: info.dev, ino: info.ino, nlink: info.nlink, type };
}

/** Why a classified target cannot be written under `authority`, or `undefined` if it can. */
export function directWriteRefusal(
  plan: Pick<DirectWritePlan, "boundaryVerified" | "diagnostics">,
  target: ClassifiedDirectWrite,
  authority: DirectWriteAuthority | undefined,
): string | undefined {
  if (authority?.unrestricted) return undefined;
  if (!plan.boundaryVerified) {
    const fatal = plan.diagnostics.find((diagnostic) => diagnostic.severity === "fatal");
    return fatal?.message.startsWith("Cannot safely inspect protected workspace metadata")
      ? fatal.message
      : `Cannot safely inspect protected workspace metadata: ${fatal?.message ?? "the Git boundary could not be verified"}`;
  }
  if (target.networkPath) {
    return `Network-mounted and UNC paths are not writable by file tools: ${target.requestedPath}`;
  }
  const approvals = authority?.approvedWrites ?? [];
  if (target.classification === "protected") {
    // Only an exact approval of the protected object itself opens it; tree
    // grants, aliases and outside-workspace increments never do (§4.1). Agent
    // metadata and Chili's state are never opened, not even by an exact approval.
    // A file inside a protected tree is not the object itself (round 6 §2): only the object opens.
    if (target.protection?.reason === "agent-metadata" || !(target.protection?.via === "path" && target.protection.object === target.canonicalPath
      && approvals.some((grant) => grant.kind === "file" && grant.path === target.canonicalPath && identityMatches(grant, target)))) {
      return `Path points to protected workspace metadata: ${target.requestedPath}`;
    }
  }
  if (target.identity.state === "existing" && target.identity.type !== "file" && target.role !== "create") {
    return `Direct writes only replace regular files: ${target.requestedPath}`;
  }
  if (target.classification === "protected") return undefined;
  if (target.classification === "outside-workspace") {
    if (approvals.some((grant) => covers(grant, target.canonicalPath) && identityMatches(grant, target))) {
      // Missing parent directories are writes too: only a tree grant may create them.
      const firstMissing = target.identity.state === "pending" && target.identity.remaining.length > 1
        ? resolve(target.identity.parent.path, target.identity.remaining[0]!) : undefined;
      if (firstMissing && !approvals.some((grant) => grant.kind === "tree" && covers(grant, firstMissing))) {
        return `An approved file write does not cover creating its missing parent directory: ${firstMissing}`;
      }
      return undefined;
    }
    return `Path must stay inside the workspace unless an approved out-of-workspace write covers it: ${target.requestedPath}`;
  }
  return undefined;
}

/** Classify and authorize every target of one call before any lock or effect; refusals reject the whole call. */
export async function planDirectWrites(
  context: Pick<ChiliToolExecutionContext, "cwd" | "directWriteAuthority" | "protectedState">,
  requests: readonly DirectWriteRequest[],
): Promise<DirectWritePlan> {
  const plan = await classifyDirectWriteTargets(context.cwd, requests, context.protectedState ? { protectedState: context.protectedState } : {});
  assertDirectWritesAuthorized(plan, context.directWriteAuthority);
  return plan;
}

/**
 * Re-run classification and authorization for one target after its lock is
 * held. With `compareIdentity` (the last check before mutating), the object
 * must also be the one that was classified and approved, so an approval cannot
 * follow a replaced file; earlier changes by the same batch are exempt.
 */
export async function recheckDirectWrite(
  context: Pick<ChiliToolExecutionContext, "cwd" | "directWriteAuthority" | "protectedState">,
  before: ClassifiedDirectWrite,
  options: { compareIdentity?: boolean } = {},
): Promise<ClassifiedDirectWrite> {
  const plan = await classifyDirectWriteTargets(context.cwd, [{ path: before.requestedPath, role: before.role }],
    context.protectedState ? { protectedState: context.protectedState } : {});
  const after = plan.targets[0]!;
  const refusal = directWriteRefusal(plan, after, context.directWriteAuthority);
  if (refusal) throw new ToolResourceError(refusal);
  assertDirectWriteUnchanged(before, after, options.compareIdentity ?? true);
  return after;
}

/** Throw the first refusal for a plan; a batch is refused as a whole before any effect. */
export function assertDirectWritesAuthorized(plan: DirectWritePlan, authority: DirectWriteAuthority | undefined): void {
  for (const target of plan.targets) {
    const refusal = directWriteRefusal(plan, target, authority);
    if (refusal) throw new ToolResourceError(refusal);
  }
}

/**
 * After waiting for locks, a target must still classify the same way and,
 * unless an earlier operation of the same batch changed it, keep its identity.
 */
export function assertDirectWriteUnchanged(before: ClassifiedDirectWrite, after: ClassifiedDirectWrite, compareIdentity: boolean): void {
  if (before.canonicalPath !== after.canonicalPath || before.classification !== after.classification) {
    throw new ToolResourceError(`File resource changed before modification: ${before.requestedPath}. Prepare the operation again.`);
  }
  if (compareIdentity && !sameIdentity(before.identity, after.identity)) {
    throw new ToolResourceError(`File changed before modification: ${before.requestedPath}. Read it again before modifying.`);
  }
}

export function sameIdentity(left: FileObjectIdentity, right: FileObjectIdentity): boolean {
  if (left.state === "existing" && right.state === "existing") return left.dev === right.dev && left.ino === right.ino && left.type === right.type;
  if (left.state === "pending" && right.state === "pending") {
    return left.parent.dev === right.parent.dev && left.parent.ino === right.parent.ino
      && left.parent.path === right.parent.path && left.remaining.join("/") === right.remaining.join("/");
  }
  return false;
}

function identityMatches(grant: ApprovedDirectWrite, target: ClassifiedDirectWrite): boolean {
  return grant.identity === undefined || grant.kind === "tree" || sameIdentity(grant.identity, target.identity);
}

function covers(grant: ApprovedDirectWrite, path: string): boolean {
  if (!isAbsolute(grant.path)) return false;
  return grant.kind === "file" ? grant.path === path : isSameOrInside(grant.path, path, false);
}

function isSameOrInside(root: string, target: string, caseInsensitive: boolean): boolean {
  const left = caseInsensitive ? root.toLowerCase() : root;
  const right = caseInsensitive ? target.toLowerCase() : target;
  const rel = relative(left, right);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function toPosix(path: string): string {
  return path.split(/[\\/]/).join("/");
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}
