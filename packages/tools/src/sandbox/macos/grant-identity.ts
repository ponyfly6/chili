import { lstatSync, watch, type FSWatcher, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import type { SandboxGrantViolation, SandboxObjectIdentity } from "../contract.js";
import { normalizeTopLevelAlias } from "./paths.js";

/**
 * Seatbelt authorizes a single-file grant by path. Inside the sandbox the
 * profile only lets that name become absent or a fresh single-link regular
 * file (profile.ts), so the process cannot point it at another object. A
 * process outside the sandbox can, e.g. by hard-linking an unapproved file onto
 * the name; the sandbox would then write that file. So:
 * - before launch, the object must still be the one that was approved;
 * - during the run, the Host watches it and ends the tree on any state the
 *   sandbox cannot produce itself (an extra hard link, a symlink, a directory).
 * Limits: an outside rename of a single-link file onto the name during the run
 * looks like the sandbox's own delete-and-recreate and is not reported, and a
 * write can land between a swap and termination. Linux bind mounts and Windows
 * ACLs are bound to the object itself and do not need this.
 */

type Snapshot =
  | { state: "absent" }
  | { state: "existing"; dev: number; ino: number; nlink: number; type: "file" | "directory" | "symlink" | "other" };

function objectType(info: Stats): "file" | "directory" | "symlink" | "other" {
  if (info.isSymbolicLink()) return "symlink";
  if (info.isFile()) return "file";
  if (info.isDirectory()) return "directory";
  return "other";
}

export function snapshot(path: string): Snapshot {
  try {
    const info = lstatSync(path);
    return { state: "existing", dev: info.dev, ino: info.ino, nlink: info.nlink, type: objectType(info) };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return { state: "absent" };
    throw error;
  }
}

/** Why `path` no longer is the object `identity` was approved for, or undefined when it still is. */
export function identityMismatch(path: string, identity: SandboxObjectIdentity): string | undefined {
  const current = snapshot(path);
  if (identity.state === "existing") {
    if (current.state === "absent") return `${path} no longer exists`;
    if (current.type !== identity.type) return `${path} is now a ${current.type}, approved as a ${identity.type}`;
    if (current.dev !== identity.dev || current.ino !== identity.ino) return `${path} was replaced by another object`;
    if (current.nlink !== identity.nlink) return `${path} gained or lost hard links (${identity.nlink} -> ${current.nlink})`;
    return undefined;
  }
  if (current.state === "existing") return `${path} was created by someone else before the command started`;
  if (normalizeTopLevelAlias(join(identity.parent.path, ...identity.remaining)) !== normalizeTopLevelAlias(path)) return `${path} does not match its approved location`;
  const parent = snapshot(identity.parent.path);
  if (parent.state !== "existing" || parent.dev !== identity.parent.dev || parent.ino !== identity.parent.ino) {
    return `the directory ${identity.parent.path} was replaced`;
  }
  return undefined;
}

export interface WatchedGrant {
  path: string;
}

/**
 * Starts watching now and reports, once, the first state the sandbox cannot
 * produce by itself: anything but "absent" or a regular file with no more links
 * than it started with.
 */
export function watchGrants(
  grants: readonly WatchedGrant[],
  onViolation: (violation: SandboxGrantViolation) => void,
  options: { intervalMs?: number } = {},
): () => void {
  const baseline = new Map(grants.map((grant) => {
    const initial = snapshot(grant.path);
    return [grant.path, initial.state === "existing" ? Math.max(1, initial.nlink) : 1] as const;
  }));
  const watchers: FSWatcher[] = [];
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    for (const watcher of watchers) watcher.close();
  };
  const check = (): void => {
    if (stopped) return;
    for (const [path, maxLinks] of baseline) {
      let now: Snapshot;
      try { now = snapshot(path); } catch (error) { report(path, `cannot inspect: ${String(error)}`); return; }
      if (now.state === "absent") continue;
      if (now.type !== "file") { report(path, `${path} was replaced by a ${now.type}`); return; }
      if (now.nlink > maxLinks) { report(path, `${path} was replaced by or linked to another file (${now.nlink} links)`); return; }
    }
  };
  const report = (path: string, reason: string): void => {
    stop();
    onViolation({ path, reason });
  };
  const timer = setInterval(check, options.intervalMs ?? 100);
  timer.unref?.();
  for (const directory of new Set(grants.map((grant) => dirname(grant.path)))) {
    try {
      const watcher = watch(directory, { persistent: false }, () => check());
      watcher.on("error", () => undefined);
      watchers.push(watcher);
    } catch { /* Polling still covers this directory. */ }
  }
  return stop;
}
