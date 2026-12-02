import { lstatSync, watch, type FSWatcher, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { SandboxLaunchRefusedError, type SandboxGrantViolation, type SandboxObjectIdentity } from "../contract.js";
import { normalizeTopLevelAlias } from "./paths.js";

/**
 * Seatbelt authorizes a single-file grant by path. Inside the sandbox the
 * profile only lets that name become absent or a regular single-link file the
 * sandbox creates (profile.ts), so the process cannot point it at another
 * object. A process outside the sandbox can, by hard-linking or renaming an
 * unapproved file onto the name; the sandbox would then write that file. So:
 * - before launch, the object must still be the one that was approved;
 * - during the run, the Host watches dev+ino and ends the tree when the name
 *   holds an object that is neither the approved one nor one the sandbox made.
 *
 * "The sandbox made it" is inferred: a new regular single-link file whose
 * birthtime is not earlier than the start of the watch. An object renamed in
 * from elsewhere normally predates the command and is reported. Limits, by
 * design of the signal: an outside process that creates a fresh file during
 * the run (or forges its birthtime) and renames it in is adopted; a sandboxed
 * `mv` of an older file onto the name is reported (the tree is ended); a
 * volume without birthtimes, or `trustBirthtime: false`, reports every new
 * inode, which also ends a legitimate delete-and-recreate. A write can still
 * land between a swap and termination. Linux bind mounts and Windows ACLs are
 * bound to the object itself and do not need this.
 */

type Snapshot =
  | { state: "absent" }
  | { state: "existing"; dev: number; ino: number; nlink: number; type: "file" | "directory" | "symlink" | "other"; birthtimeMs: number };

function objectType(info: Stats): "file" | "directory" | "symlink" | "other" {
  if (info.isSymbolicLink()) return "symlink";
  if (info.isFile()) return "file";
  if (info.isDirectory()) return "directory";
  return "other";
}

export function snapshot(path: string): Snapshot {
  try {
    const info = lstatSync(path);
    return { state: "existing", dev: info.dev, ino: info.ino, nlink: info.nlink, type: objectType(info), birthtimeMs: info.birthtimeMs };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return { state: "absent" };
    throw error;
  }
}

/** Called only for named targets. A directory grant does not inventory its contents. */
export function assertSingleLinkFile(path: string, current = snapshot(path)): void {
  if (current.state === "existing" && current.type === "file" && current.nlink > 1) {
    throw new SandboxLaunchRefusedError("not_authorizable", `Cannot grant writes to a file with hard-link aliases: ${path}`);
  }
}

/** Why `path` no longer is the object `identity` was approved for, or undefined when it still is. */
export function identityMismatch(path: string, identity: SandboxObjectIdentity, current = snapshot(path)): string | undefined {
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

export interface WatchGrantsOptions {
  intervalMs?: number;
  /** Adopt new inodes born during the run as sandbox-created (default true; false ends the tree on any new inode). */
  trustBirthtime?: boolean;
}

/**
 * Starts watching now and reports, once, the first object at a granted name
 * that is neither the approved object nor one created during the run.
 */
export function watchGrants(
  grants: readonly WatchedGrant[],
  onViolation: (violation: SandboxGrantViolation) => void,
  options: WatchGrantsOptions = {},
): () => void {
  // Date.now() is floored to whole milliseconds, so the real start lies in
  // [startedAt, startedAt + 1). Anything born before the watch started has a
  // birthtime below startedAt + 1; the sandboxed command starts far later.
  const bornAfter = Date.now() + 1;
  const trustBirthtime = options.trustBirthtime !== false;
  const states = new Map(grants.map((grant) => {
    const initial = snapshot(grant.path);
    return [grant.path, {
      maxLinks: initial.state === "existing" ? Math.max(1, initial.nlink) : 1,
      known: new Set(initial.state === "existing" ? [`${initial.dev}:${initial.ino}`] : []),
    }] as const;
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
    for (const [path, state] of states) {
      let now: Snapshot;
      try { now = snapshot(path); } catch (error) { report(path, `cannot inspect: ${String(error)}`); return; }
      if (now.state === "absent") continue;
      if (now.type !== "file") { report(path, `${path} was replaced by a ${now.type}`); return; }
      if (now.nlink > state.maxLinks) { report(path, `${path} was replaced by or linked to another file (${now.nlink} links)`); return; }
      const key = `${now.dev}:${now.ino}`;
      if (state.known.has(key)) continue;
      const bornDuringRun = now.birthtimeMs > 0 && now.birthtimeMs >= bornAfter;
      if (trustBirthtime && bornDuringRun) { state.known.add(key); continue; }
      report(path, bornDuringRun
        ? `${path} now holds a different file (strict mode ends the run on any new object)`
        : `${path} now holds a file created before the command started (replaced from outside)`);
      return;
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
