import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { SandboxProtectedObject, SandboxWriteTarget } from "./contract.js";

/**
 * Launch-time hard-link scan shared by every backend (design §4.2).
 *
 * Seatbelt judges a write by the name it was opened through, so a pre-existing
 * workspace name for an inode that also lives outside the write roots lets a
 * sandboxed process change that outside inode. Every regular file with
 * `st_nlink > 1` is therefore accounted for: when all of its names are found
 * inside writable parts of the write roots it is safe; otherwise each writable
 * name becomes a protected object. Runtime-created aliases are refused by the
 * kernel on macOS (see macos/hardlink-spike.test.ts), so this scan is enough.
 */

export interface HardlinkScanLimits {
  /** Directory entries visited across all roots before the scan gives up. */
  maxEntries: number;
  /** Distinct protected objects the scan may produce before it gives up. */
  maxProtectedObjects: number;
  timeBudgetMs: number;
  concurrency: number;
}

export const DEFAULT_HARDLINK_SCAN_LIMITS: HardlinkScanLimits = Object.freeze({
  maxEntries: 250_000,
  maxProtectedObjects: 4_096,
  timeBudgetMs: 10_000,
  concurrency: 64,
});

/**
 * Package-manager trees whose files are hard links into a store outside the
 * workspace. They are protected as whole read-only trees and never walked.
 */
export const PACKAGE_STORE_LINK_DIRECTORIES: readonly string[] = Object.freeze([`node_modules${sep}.pnpm`]);

export interface HardlinkScanInput {
  writeRoots: readonly SandboxWriteTarget[];
  /**
   * Regions the sandbox cannot write (protected objects, deny-read paths). They
   * are not walked, and names inside them never count as safe names.
   */
  readOnly?: readonly { path: string; kind: "file" | "tree"; except?: readonly string[] }[];
  limits?: Partial<HardlinkScanLimits>;
  signal?: AbortSignal;
}

export interface HardlinkScanResult {
  /** `hardlink-alias` files and `package-store-link` trees to add to the policy. */
  protectedObjects: SandboxProtectedObject[];
  scannedEntries: number;
  /** Inodes with names outside the writable roots. */
  unsafeInodes: number;
}

export type HardlinkScanFailure = "entry_limit" | "protected_object_limit" | "time_budget" | "aborted";

export class HardlinkScanError extends Error {
  override readonly name = "HardlinkScanError";
  constructor(readonly reason: HardlinkScanFailure, message: string) {
    super(message);
  }
}

interface InodeNames {
  nlink: number;
  names: Set<string>;
}

export async function scanWriteRootHardlinks(input: HardlinkScanInput): Promise<HardlinkScanResult> {
  const limits = { ...DEFAULT_HARDLINK_SCAN_LIMITS, ...input.limits };
  const deadline = Date.now() + limits.timeBudgetMs;
  const readOnly = (input.readOnly ?? []).map((region) => ({ ...region, path: trimTrailingSeparator(region.path),
    except: (region.except ?? []).map(trimTrailingSeparator) }));
  // A tree's exceptions stay writable, so they are walked like any write root.
  const isReadOnly = (path: string): boolean => readOnly.some((region) => region.kind === "tree"
    ? isInside(region.path, path) && !region.except.some((kept) => isInside(kept, path)) : region.path === path);
  /** A read-only directory on the way to one of its tree's exceptions: walked, its own files still skipped. */
  const leadsToException = (path: string): boolean => readOnly.some((region) => region.except.some((kept) => kept !== path && isInside(path, kept)));
  const inodes = new Map<string, InodeNames>();
  const storeTrees = new Set<string>();
  const unverifiableTrees = new Set<string>();
  const visitedDirectories = new Set<string>();
  let scannedEntries = 0;

  const check = (): void => {
    if (input.signal?.aborted) throw new HardlinkScanError("aborted", "Hard-link scan was aborted.");
    if (Date.now() > deadline) {
      throw new HardlinkScanError("time_budget", `Hard-link scan exceeded its ${limits.timeBudgetMs} ms budget; write-root aliases cannot be verified.`);
    }
    if (scannedEntries > limits.maxEntries) {
      throw new HardlinkScanError("entry_limit", `Write roots exceed ${limits.maxEntries} entries; hard-link aliases cannot be verified.`);
    }
  };

  const recordFile = async (path: string): Promise<void> => {
    if (isReadOnly(path)) return;
    let info;
    try {
      info = await lstat(path);
      // Only multi-link files need an exact (bigint) identity.
      if (!info.isFile() || info.nlink <= 1) return;
      info = await lstat(path, { bigint: true });
    } catch (error) { if (isMissing(error)) return; throw error; }
    if (!info.isFile() || info.nlink <= 1n) return;
    const key = `${info.dev}:${info.ino}`;
    const entry = inodes.get(key) ?? { nlink: Number(info.nlink), names: new Set<string>() };
    entry.names.add(path);
    inodes.set(key, entry);
  };

  const pending: string[] = [];
  for (const root of input.writeRoots) {
    const path = trimTrailingSeparator(root.path);
    if (!isAbsolute(path)) throw new Error(`Write root must be absolute: ${root.path}`);
    if (isReadOnly(path) && !leadsToException(path)) continue;
    let info;
    try { info = await lstat(path); }
    catch (error) { if (isMissing(error)) continue; throw error; }
    if (root.kind === "tree" && info.isDirectory()) pending.push(path);
    else if (info.isFile()) await recordFile(path);
  }

  const visitDirectory = async (directory: string): Promise<string[]> => {
    if (visitedDirectories.has(directory)) return [];
    visitedDirectories.add(directory);
    let entries: Dirent[];
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if (isMissing(error)) return [];
      // A directory that cannot be listed cannot be shown alias-free.
      unverifiableTrees.add(directory);
      return [];
    }
    const children: string[] = [];
    const files: string[] = [];
    for (const entry of entries) {
      scannedEntries += 1;
      const path = join(directory, entry.name);
      if (isReadOnly(path)) {
        if (entry.isDirectory() && leadsToException(path)) children.push(path);
        continue;
      }
      if (entry.isDirectory()) {
        if (isPackageStoreLinkDirectory(path)) storeTrees.add(path);
        else children.push(path);
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
    check();
    await forEachConcurrently(files, limits.concurrency, recordFile);
    return children;
  };

  // Level-synchronous breadth-first walk with a bounded worker pool per level.
  for (let level = pending; level.length > 0;) {
    const next: string[] = [];
    await forEachConcurrently(level, limits.concurrency, async (directory) => {
      check();
      next.push(...await visitDirectory(directory));
    });
    level = next;
  }

  const protectedObjects: SandboxProtectedObject[] = [];
  for (const path of [...storeTrees].sort()) protectedObjects.push({ path, kind: "tree", reason: "package-store-link" });
  for (const path of [...unverifiableTrees].sort()) protectedObjects.push({ path, kind: "tree", reason: "hardlink-alias" });
  const aliasNames = new Set<string>();
  let unsafeInodes = 0;
  for (const { nlink, names } of inodes.values()) {
    if (names.size >= nlink) continue;
    unsafeInodes += 1;
    for (const name of names) aliasNames.add(name);
  }
  // Package trees with outside aliases become read-only as a unit (design §4.2).
  const collapsed = new Set<string>();
  for (const name of aliasNames) {
    const store = enclosingNodeModules(name, input.writeRoots);
    if (store) collapsed.add(store);
  }
  for (const path of [...collapsed].sort()) {
    if (!storeTrees.has(path)) protectedObjects.push({ path, kind: "tree", reason: "package-store-link" });
  }
  for (const name of [...aliasNames].sort()) {
    if ([...collapsed].some((tree) => isInside(tree, name))) continue;
    protectedObjects.push({ path: name, kind: "file", reason: "hardlink-alias" });
  }
  if (protectedObjects.length > limits.maxProtectedObjects) {
    throw new HardlinkScanError(
      "protected_object_limit",
      `Write roots contain ${protectedObjects.length} hard-link aliases (limit ${limits.maxProtectedObjects}); they cannot all be protected.`,
    );
  }
  return { protectedObjects, scannedEntries, unsafeInodes };
}

async function forEachConcurrently<T>(items: readonly T[], concurrency: number, run: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const worker = async (): Promise<void> => {
    while (index < items.length) await run(items[index++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
}

function isPackageStoreLinkDirectory(path: string): boolean {
  return PACKAGE_STORE_LINK_DIRECTORIES.some((suffix) => path.endsWith(`${sep}${suffix}`));
}

/** The outermost `node_modules` directory below the write root that contains `path`. */
function enclosingNodeModules(path: string, roots: readonly SandboxWriteTarget[]): string | undefined {
  const root = roots
    .filter((candidate) => candidate.kind === "tree" && isInside(trimTrailingSeparator(candidate.path), path))
    .map((candidate) => trimTrailingSeparator(candidate.path))
    .sort((a, b) => a.length - b.length)[0];
  if (!root) return undefined;
  const parts = relative(root, dirname(path)).split(sep);
  const at = parts.indexOf("node_modules");
  return at < 0 ? undefined : join(root, ...parts.slice(0, at + 1));
}

export function isInside(root: string, path: string): boolean {
  const local = relative(root, path);
  return local === "" || (!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
}

function trimTrailingSeparator(path: string): string {
  return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

