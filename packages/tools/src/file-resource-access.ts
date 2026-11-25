import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { canonicalAbsoluteResourcePath, canonicalResourcePattern } from "./resource-policy.js";
import type { ChiliToolExecutionContext, ToolResourceDenials } from "./types.js";

export function isToolOutputPath(relativePath: string): boolean {
  return relativePath === ".chili/tool-results" || relativePath.startsWith(".chili/tool-results/");
}

/**
 * Canonical identity of a read candidate: `resolve(cwd, relative)` inside the
 * workspace, the canonical absolute path outside it. Whole-disk reads are
 * permitted by the tool (design §3.2); explicit denials (X.read), the delegated
 * read bound (D.read) and the Host's resource check still apply.
 */
async function canonicalReadPath(context: ChiliToolExecutionContext, path: string): Promise<{ identity: string; relativeOrAbsolute: string }> {
  const relativeOrAbsolute = await canonicalResourcePattern(context.cwd, path, true, { allowOutsideWorkspace: true, allowMultiLink: true });
  return { identity: resolve(context.cwd, relativeOrAbsolute), relativeOrAbsolute };
}

/**
 * A hard link is another name for the same file, so a path-based read limit
 * cannot prove which name was authorized. Multi-link files (common in pnpm and
 * Bun stores) stay readable under whole-disk reads and are refused only while a
 * path-based read limit (X.read, D.read or a resource hook) applies to the call.
 */
function pathLimitedReads(context: ChiliToolExecutionContext, denials: ToolResourceDenials | undefined, bounds: readonly string[][]): boolean {
  return (denials?.readPaths.length ?? 0) > 0 || bounds.length > 0 || context.assertFileResourceAccess !== undefined;
}

async function isMultiLinkFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.nlink > 1;
  } catch { return false; }
}

/** Discovery may see names internally; only authorized canonical names may escape. */
export async function readableFileResources(context: ChiliToolExecutionContext, paths: readonly string[]): Promise<string[]> {
  context.signal.throwIfAborted();
  await context.assertCurrentAuthorization?.();
  const workspace = await realpath(context.cwd);
  // One policy snapshot per batch, rather than loading Host/store state for
  // each candidate. The authoritative bulk check below catches later revocation.
  const denials = await context.currentResourceDenials?.();
  const bounds = await readBounds(context);
  const permitted: string[] = [];
  for (const path of paths) {
    context.signal.throwIfAborted();
    const { identity, relativeOrAbsolute } = await canonicalReadPath(context, path);
    if (isToolOutputPath(relativeOrAbsolute)) continue;
    const physicalPath = isAbsolute(relativeOrAbsolute) ? relativeOrAbsolute : resolve(workspace, relativeOrAbsolute);
    if (isDeniedRead(physicalPath, denials) || !withinReadBounds(physicalPath, bounds)) continue;
    if (pathLimitedReads(context, denials, bounds) && await isMultiLinkFile(physicalPath)) continue;
    permitted.push(identity);
  }
  await assertAllowedResources(context, permitted);
  return permitted;
}

/** No content is streamed before this final policy check. */
export async function assertReadableFileResources(context: ChiliToolExecutionContext, paths: readonly string[]): Promise<void> {
  context.signal.throwIfAborted();
  await context.assertCurrentAuthorization?.();
  const workspace = await realpath(context.cwd);
  const denials = await context.currentResourceDenials?.();
  const bounds = await readBounds(context);
  for (const path of paths) {
    context.signal.throwIfAborted();
    const { identity, relativeOrAbsolute } = await canonicalReadPath(context, path);
    if (identity !== path) {
      throw new Error("File access changed during this operation; no results were returned.");
    }
    const physicalPath = isAbsolute(relativeOrAbsolute) ? relativeOrAbsolute : resolve(workspace, relativeOrAbsolute);
    if (isDeniedRead(physicalPath, denials)) {
      throw new Error("File resource authorization changed or could not be verified; no results were returned.");
    }
    if (!withinReadBounds(physicalPath, bounds)) {
      throw new Error("This path is outside the delegated read scope; no results were returned.");
    }
    if (pathLimitedReads(context, denials, bounds) && await isMultiLinkFile(physicalPath)) {
      throw new Error("Resource permissions refuse multi-link targets while a path-based read limit applies; no results were returned.");
    }
  }
  await assertAllowedResources(context, paths);
}

async function assertAllowedResources(context: ChiliToolExecutionContext, paths: readonly string[]): Promise<void> {
  try { await context.assertFileResourceAccess?.(paths, "read"); }
  catch (error) {
    context.signal.throwIfAborted();
    // A policy may change after discovery. Do not disclose the newly denied
    // candidate's name through the operation's error result.
    throw new Error("File resource authorization changed or could not be verified; no results were returned.", { cause: error });
  }
}

function isDeniedRead(physicalPath: string, denials: ToolResourceDenials | undefined): boolean {
  return denials?.readPaths.some((denied) => isSameOrInside(denied, physicalPath)) ?? false;
}

/** Every defined delegated read list must contain the path (the intersection D.read). */
async function readBounds(context: ChiliToolExecutionContext): Promise<string[][]> {
  const lists = [context.executionPolicy?.read, context.callerToolPolicy?.read].filter((list): list is readonly string[] => list !== undefined);
  return Promise.all(lists.map(async (list) => {
    const entries = list.map((entry) => entry.trim()).filter(Boolean);
    if (entries.includes("*")) return ["*"];
    return Promise.all(entries.map((entry) => canonicalAbsoluteResourcePath(context.cwd, entry)));
  }));
}

function withinReadBounds(physicalPath: string, bounds: readonly string[][]): boolean {
  return bounds.every((list) => list.includes("*") || list.some((root) => isSameOrInside(root, physicalPath)));
}

function isSameOrInside(root: string, path: string): boolean {
  if (path === root) return true;
  const rel = relative(root, path);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** Git may read historical/renamed objects or run hooks beyond input pathspecs. */
export async function assertGitResourceAccess(context: ChiliToolExecutionContext, _mutates: boolean): Promise<void> {
  context.signal.throwIfAborted();
  await context.assertCurrentAuthorization?.();
  const denials = await context.currentResourceDenials?.();
  if (denials?.readPaths.length || denials?.writePaths.length) {
    throw new Error("Git cannot prove that this operation avoids denied file resources; the operation was refused.");
  }
  if (context.executionPolicy?.writeScope !== undefined || context.executionPolicy?.executeScope !== undefined) {
    throw new Error("Git filters and hooks cannot enforce the current file/process scope; the operation was refused.");
  }
}
