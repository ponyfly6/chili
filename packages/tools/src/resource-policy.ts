import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { isSafeRelativePath, toPosixPath } from "./workspace-path.js";
import type { ToolResourceSpecWithDefaults } from "./types.js";
import { ToolResourceError } from "./errors.js";

const FILE_PERMISSIONS = new Set(["read", "read_image", "write", "edit", "glob", "grep"]);
export const FILE_READ_PERMISSIONS = ["read", "read_image", "glob", "grep"] as const;
export const FILE_WRITE_PERMISSIONS = ["write", "edit"] as const;

export function isFilePermission(permission: string): boolean {
  return FILE_PERMISSIONS.has(permission.toLowerCase());
}

export interface CanonicalResourceOptions {
  /**
   * Return an absolute canonical path for a target outside the workspace
   * instead of refusing it. Inside the workspace the result stays a
   * workspace-relative POSIX path, so "absolute" always means "outside".
   */
  allowOutsideWorkspace?: boolean;
  /** Direct writes replace multi-link files with a new inode, so aliases cannot reach other links. */
  allowMultiLink?: boolean;
}

/** Resolve the actual target, including symlinked parents of not-yet-created files. */
export async function canonicalResourcePattern(
  cwd: string,
  pattern: string,
  literal = false,
  options: CanonicalResourceOptions = {},
): Promise<string> {
  if (pattern === "*" && !literal) return pattern;
  const workspace = await realpath(resolve(cwd));
  let wildcard = literal ? -1 : pattern.search(/[?*[]/);
  if (wildcard >= 0) {
    try {
      // Existing names may contain shell/glob characters. Resolve that resource
      // before treating an unresolvable rule as a wildcard expression.
      await realpath(resolve(cwd, pattern));
      wildcard = -1;
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
    }
  }
  const prefix = wildcard < 0 ? pattern : pattern.slice(0, wildcard);
  const separator = prefix.lastIndexOf("/");
  const root = wildcard < 0 ? pattern : separator < 0 ? "." : prefix.slice(0, separator) || "/";
  const suffix = wildcard < 0 ? "" : separator < 0 ? pattern : pattern.slice(separator + 1);
  const target = await canonicalExistingAncestor(resolve(cwd, root), options.allowMultiLink === true);
  const path = suffix ? resolve(target, suffix) : target;
  const normalized = relative(workspace, path);
  if (normalized !== "" && !isSafeRelativePath(normalized)) {
    if (options.allowOutsideWorkspace) return path;
    throw new ToolResourceError(`Path must stay inside the workspace: ${pattern}`);
  }
  return normalized === "" ? "." : toPosixPath(normalized);
}

/** A canonical file resource pattern names a target outside the workspace. */
export function isOutsideWorkspaceResource(pattern: string): boolean {
  return pattern !== "*" && isAbsolute(pattern);
}

export async function canonicalToolResources<T extends ToolResourceSpecWithDefaults>(
  cwd: string,
  spec: T,
): Promise<T> {
  if (!isFilePermission(spec.permission)) return spec;
  const permission = spec.permission.toLowerCase();
  const literal = permission !== "glob" && permission !== "grep";
  // Out-of-workspace and protected targets are classified here and decided by
  // the execution gate and the tool itself; they are not input errors (§3.2).
  // Multi-link targets are allowed here: writes replace the directory entry with
  // a fresh inode, and reads refuse aliases only while a path-based read limit
  // applies (file-resource-access.ts), so whole-disk reads cover package stores.
  const patterns = await Promise.all(spec.patterns.map((pattern) => canonicalResourcePattern(cwd, pattern, literal, {
    allowOutsideWorkspace: true,
    allowMultiLink: true,
  })));
  const outsidePaths = patterns.filter(isOutsideWorkspaceResource);
  return {
    ...spec,
    patterns,
    metadata: { ...spec.metadata, outsideWorkspace: outsidePaths.length > 0, ...(outsidePaths.length ? { outsidePaths } : {}) },
  };
}

/** Canonical absolute identity, including a missing tail; paths may be outside cwd. */
export async function canonicalAbsoluteResourcePath(cwd: string, path: string): Promise<string> {
  return canonicalExistingAncestor(resolve(cwd, path));
}

async function canonicalExistingAncestor(path: string, allowMultiLink = false): Promise<string> {
  try {
    const canonical = await realpath(path);
    const info = await stat(canonical);
    if (!allowMultiLink && info.isFile() && info.nlink > 1) {
      throw new ToolResourceError("Resource permissions refuse multi-link targets because file aliases cannot be safely authorized.");
    }
    return canonical;
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return resolve(await canonicalExistingAncestor(parent, allowMultiLink), relative(parent, path));
  }
}
