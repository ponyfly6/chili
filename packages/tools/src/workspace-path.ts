import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { classifyDirectWriteTargets, directWriteRefusal } from "./direct-write-targets.js";
import { ToolResourceError } from "./errors.js";
import { isNetworkPath, isUncPath } from "./network-path.js";

export interface WorkspacePath {
  absolutePath: string;
  relativePath: string;
}

export interface ResolveWorkspacePathOptions {
  allowWorkspaceRoot?: boolean;
}

/** Strict workspace-only resolution for tools that never leave the workspace. */
export function resolveWorkspacePath(
  workspaceInput: string,
  path: string,
  options: ResolveWorkspacePathOptions = {},
): WorkspacePath {
  const workspace = resolve(workspaceInput);
  const absolutePath = resolve(workspace, path);
  const relativePath = relative(workspace, absolutePath);
  if (relativePath === "") {
    if (options.allowWorkspaceRoot) return { absolutePath, relativePath: "." };
    throw new ToolResourceError(`Path must stay inside the workspace: ${path}`);
  }
  if (!isSafeRelativePath(relativePath)) {
    throw new ToolResourceError(`Path must stay inside the workspace: ${path}`);
  }
  return { absolutePath, relativePath: toPosixPath(relativePath) };
}

/**
 * A file-tool target that may lie outside the workspace. Display (workspace
 * relative inside, canonical absolute outside) is separate from authorization,
 * which is decided by the execution gate, explicit denials and delegation.
 */
export interface ReadableToolPath {
  /** `resolve(workspace, path)`: the identity used for locks and resource checks. */
  absolutePath: string;
  /** Symlink-free location of the object. */
  canonicalPath: string;
  /** Workspace-relative POSIX path when inside the workspace, otherwise the canonical absolute path. */
  displayPath: string;
  outsideWorkspace: boolean;
}

/** Resolve an existing read target anywhere the current user can read, refusing network mounts. */
export async function resolveReadablePath(
  workspaceInput: string,
  path: string,
  options: ResolveWorkspacePathOptions = {},
): Promise<ReadableToolPath> {
  if (isUncPath(path)) throw networkPathError(path);
  const workspace = resolve(workspaceInput);
  const absolutePath = resolve(workspace, path);
  const workspaceRealPath = await realpath(workspace);
  const canonicalPath = await realpath(absolutePath);
  const inside = relative(workspaceRealPath, canonicalPath);
  if (inside === "" && !options.allowWorkspaceRoot) {
    throw new ToolResourceError(`Path must name a file or directory below the workspace root: ${path}`);
  }
  const outsideWorkspace = inside !== "" && !isSafeRelativePath(inside);
  if (await isNetworkPath(canonicalPath)) throw networkPathError(path);
  const logical = relative(workspace, absolutePath);
  return {
    absolutePath,
    canonicalPath,
    displayPath: outsideWorkspace
      ? canonicalPath
      : logical === "" ? "." : isSafeRelativePath(logical) ? toPosixPath(logical) : toPosixPath(inside) || ".",
    outsideWorkspace,
  };
}

export async function assertExistingPathInsideWorkspace(
  workspaceInput: string,
  target: WorkspacePath,
  originalPath = target.relativePath,
): Promise<void> {
  const workspaceRealPath = await realpath(resolve(workspaceInput));
  const targetRealPath = await realpath(target.absolutePath);
  assertRealPathInsideWorkspace(workspaceRealPath, targetRealPath, originalPath);
}

export async function assertWritablePathInsideWorkspace(
  workspaceInput: string,
  target: WorkspacePath,
  originalPath = target.relativePath,
): Promise<void> {
  const workspaceRealPath = await realpath(resolve(workspaceInput));
  try {
    const targetRealPath = await realpath(target.absolutePath);
    assertRealPathInsideWorkspace(workspaceRealPath, targetRealPath, originalPath);
    return;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }

  try {
    await lstat(target.absolutePath);
    throw new ToolResourceError(`Path must stay inside the workspace: ${originalPath}`);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }

  const parent = await nearestExistingParent(target.absolutePath);
  const parentRealPath = await realpath(parent);
  assertRealPathInsideWorkspace(workspaceRealPath, parentRealPath, originalPath);
}

/** Workspace-only, unprotected, single-link target (used by Git-backed patching). */
export async function assertDirectWritablePathInsideWorkspace(
  workspaceInput: string,
  target: WorkspacePath,
  originalPath = target.relativePath,
): Promise<void> {
  await assertPathOutsideProtectedWorkspaceMetadata(workspaceInput, target, originalPath);
  await assertWritablePathInsideWorkspace(workspaceInput, target, originalPath);
  await assertExistingTargetHasSingleLink(target.absolutePath, originalPath);
}

/**
 * Refuse protected control objects (design §4.1): Git configuration, hooks,
 * pointers and their locks as resolved by the Git topology, plus `.chili`,
 * `.agents` and `.codex`. Fails closed when the boundary cannot be proven.
 */
export async function assertPathOutsideProtectedWorkspaceMetadata(
  workspaceInput: string,
  target: Pick<WorkspacePath, "absolutePath">,
  originalPath: string = target.absolutePath,
): Promise<void> {
  const plan = await classifyDirectWriteTargets(workspaceInput, [{ path: target.absolutePath, role: "update" }]);
  const classified = plan.targets[0]!;
  if (!plan.boundaryVerified) throw new Error(directWriteRefusal(plan, classified, undefined));
  if (classified.classification === "protected") throw protectedMetadataPathError(originalPath);
}

export function isSafeRelativePath(path: string): boolean {
  return path.length > 0 && !isAbsolute(path) && !path.startsWith("/") && !path.split(/[\\/]/).includes("..");
}

export function toPosixPath(path: string): string {
  return path.split(/[\\/]/).join("/");
}

export function toPosixRelative(from: string, to: string): string {
  const rel = relative(from, to);
  return rel.length === 0 ? "." : toPosixPath(rel);
}

/** Workspace-relative display inside the workspace, absolute outside it. */
export function displayToolPath(workspace: string, absolutePath: string): string {
  const rel = relative(resolve(workspace), absolutePath);
  if (rel === "") return ".";
  return isSafeRelativePath(rel) ? toPosixPath(rel) : absolutePath;
}

async function nearestExistingParent(path: string): Promise<string> {
  let current = dirname(path);
  while (true) {
    try {
      await lstat(current);
      return current;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      const next = dirname(current);
      if (next === current) throw error;
      current = next;
    }
  }
}

function assertRealPathInsideWorkspace(workspaceRealPath: string, targetRealPath: string, originalPath: string): void {
  const rel = relative(workspaceRealPath, targetRealPath);
  if (rel === "" || isSafeRelativePath(rel)) return;
  throw new ToolResourceError(`Path must stay inside the workspace: ${originalPath}`);
}

async function assertExistingTargetHasSingleLink(path: string, originalPath: string): Promise<void> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.nlink <= 1) return;
    throw new ToolResourceError(
      `Direct writes refuse existing multi-link targets: ${originalPath} has ${info.nlink} hard links`,
    );
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
}

function protectedMetadataPathError(originalPath: string): Error {
  return new ToolResourceError(`Path points to protected workspace metadata: ${originalPath}`);
}

function networkPathError(path: string): Error {
  return new ToolResourceError(`Network-mounted and UNC paths are not available to file tools in this release: ${path}`);
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
