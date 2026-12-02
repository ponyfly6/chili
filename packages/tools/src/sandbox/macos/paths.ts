import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { SandboxLaunchRefusedError } from "../contract.js";

/**
 * Seatbelt evaluates filters against resolved paths, so every path placed in a
 * profile must be spelled the way the kernel will see it.
 */

/** Characters that cannot be embedded in an SBPL string or regex literal. */
const UNREPRESENTABLE = /["\0\n\r]/u;

export function assertRepresentable(path: string): void {
  if (!isAbsolute(path)) throw new SandboxLaunchRefusedError("not_authorizable", `Sandbox paths must be absolute: ${path}`);
  if (UNREPRESENTABLE.test(path)) {
    throw new SandboxLaunchRefusedError("not_authorizable", `Path cannot be represented safely in a Seatbelt profile: ${JSON.stringify(path)}`);
  }
}

/**
 * Rewrites a top-level macOS alias (`/tmp`, `/var`, `/etc` → `/private/…`) and
 * leaves every other component untouched.
 */
export function normalizeTopLevelAlias(path: string): string {
  const absolute = resolve(path);
  const parts = absolute.split(sep).filter(Boolean);
  if (parts.length === 0) return absolute;
  const top = `${sep}${parts[0]}`;
  try {
    if (!lstatSync(top).isSymbolicLink()) return absolute;
    return join(realpathSync.native(top), ...parts.slice(1));
  } catch (error) {
    if (isMissing(error)) return absolute;
    throw error;
  }
}

/**
 * Write roots must not traverse user-controlled symlinks: a later command could
 * retarget the link and inherit the grant (Codex seatbelt.rs:378-398).
 */
export function normalizeWriteRoot(path: string): string {
  assertRepresentable(path);
  const normalized = normalizeTopLevelAlias(path);
  const parts = normalized.split(sep).filter(Boolean);
  for (let index = 2; index <= parts.length; index += 1) {
    const prefix = `${sep}${parts.slice(0, index).join(sep)}`;
    let info;
    try { info = lstatSync(prefix); }
    catch (error) { if (isMissing(error)) break; throw error; }
    if (info.isSymbolicLink()) {
      throw new SandboxLaunchRefusedError(
        "not_authorizable",
        `Write root ${path} contains symlink component ${prefix}; symlinked write roots are not supported.`,
      );
    }
  }
  return normalized;
}

/** Canonical spelling of the longest existing ancestor followed by the missing suffix. */
export function canonicalizeLoosely(path: string): string {
  const absolute = normalizeTopLevelAlias(path);
  const missing: string[] = [];
  let current = absolute;
  while (true) {
    try {
      return join(realpathSync.native(current), ...missing.reverse());
    } catch (error) {
      // realpath(3) refuses sockets (EOPNOTSUPP); resolve the directory instead.
      if (isUnsupported(error) && !lstatSync(current).isSymbolicLink()) {
        return join(canonicalizeLoosely(dirname(current)), current.slice(dirname(current).length + 1), ...missing.reverse());
      }
      if (!isMissing(error)) throw error;
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(current.slice(parent === sep ? 1 : parent.length + 1));
      current = parent;
    }
  }
}

/** Distinct spellings (logical and resolved) that Seatbelt may see for `path`. */
export function pathSpellings(path: string): string[] {
  const logical = normalizeTopLevelAlias(path);
  const resolved = canonicalizeLoosely(path);
  return resolved === logical ? [logical] : [logical, resolved];
}

/** Existing conventional stores at declared tree roots, including resolved symlink targets.
 * These named lookups let us pin their ancestors without anchoring unrelated npm directories.
 */
export function conventionalPnpmStores(roots: readonly string[]): string[] {
  const stores = new Set<string>();
  for (const root of roots) {
    const store = join(root, "node_modules", ".pnpm");
    try {
      if (exists(store)) {
        for (const path of pathSpellings(store)) stores.add(path);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM"))) throw error;
      // Pin the logical store and its ancestors if this one named lookup is inaccessible.
      stores.add(store);
    }
  }
  return [...stores];
}

/**
 * The highest ancestor of `path` (or `path` itself) that does not exist yet.
 * Denying its creation also stops a prepared directory from being renamed into
 * place, which would make the protected path appear without a create check.
 */
export function topmostMissing(path: string): string {
  let candidate = path;
  while (true) {
    const parent = dirname(candidate);
    if (parent === candidate || exists(parent)) return candidate;
    candidate = parent;
  }
}

export function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function isUnsupported(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EOPNOTSUPP";
}

export function regexEscape(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}
