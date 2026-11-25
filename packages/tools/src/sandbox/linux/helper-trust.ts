/**
 * Where the Linux helper may come from, and when it is trusted.
 *
 * The helper's outer stage runs on the host, outside the sandbox, so a helper
 * binary the sandboxed command could have written (anything under a write
 * root, a group/world-writable directory, a file owned by someone else) would
 * be an escape. Only fixed locations are searched and every candidate must
 * pass `linuxHelperTrustProblem` against the launch's write roots.
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const LINUX_SANDBOX_HELPER_ENV = "CHILI_LINUX_SANDBOX_HELPER";
export const LINUX_SANDBOX_HELPER_NAME = "chili-linux-sandbox";

function rustArch(): string {
  return process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
}

/**
 * Candidate locations in order: `$CHILI_LINUX_SANDBOX_HELPER` (set by whoever
 * starts the Host, never by a tool call), next to the running executable (the
 * packaged CLI), `$CHILI_HOME/bin`, then the repository's cargo output
 * (static musl build first) for development checkouts.
 */
export function linuxHelperCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const fromEnv = env[LINUX_SANDBOX_HELPER_ENV];
  if (fromEnv) return [resolve(fromEnv)];
  const here = dirname(fileURLToPath(import.meta.url));
  const repoNative = resolve(here, "../../../../../native/linux-sandbox/target");
  const chiliHome = env.CHILI_HOME || join(homedir(), ".chili");
  return [
    join(dirname(process.execPath), LINUX_SANDBOX_HELPER_NAME),
    join(chiliHome, "bin", LINUX_SANDBOX_HELPER_NAME),
    join(repoNative, `${rustArch()}-unknown-linux-musl`, "release", LINUX_SANDBOX_HELPER_NAME),
    join(repoNative, "release", LINUX_SANDBOX_HELPER_NAME),
  ];
}

function exists(path: string): boolean {
  try { statSync(path); return true; } catch { return false; }
}

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function realOrSelf(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/**
 * Why `path` must not be run as the helper, or undefined when it may.
 * `writable` lists every path the sandboxed command can write (write roots,
 * the private temp directory, the workspace).
 */
export function linuxHelperTrustProblem(path: string, writable: readonly string[] = [], uid: number = process.getuid?.() ?? -1): string | undefined {
  let real: string;
  try { real = realpathSync(path); }
  catch { return `the helper ${path} does not exist`; }
  const info = lstatSync(real);
  if (!info.isFile()) return `the helper ${real} is not a regular file`;
  if ((info.mode & 0o111) === 0) return `the helper ${real} is not executable`;
  const trustedOwner = (owner: number): boolean => owner === 0 || owner === uid;
  if (!trustedOwner(info.uid)) return `the helper ${real} is owned by uid ${info.uid}, not by root or the current user`;
  if ((info.mode & 0o022) !== 0) return `the helper ${real} is writable by other users (mode ${(info.mode & 0o777).toString(8)})`;
  for (let dir = dirname(real); ; dir = dirname(dir)) {
    const parent = lstatSync(dir);
    if (!trustedOwner(parent.uid)) return `the helper's directory ${dir} is owned by uid ${parent.uid}`;
    // Sticky world-writable directories (/tmp) let nobody else replace our entries.
    if ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) return `the helper's directory ${dir} is writable by other users`;
    if (dirname(dir) === dir) break;
  }
  for (const root of writable) {
    const resolved = realOrSelf(root);
    if (within(resolved, real)) return `the helper ${real} is inside ${resolved}, which sandboxed commands can write`;
  }
  return undefined;
}

export interface ResolvedLinuxHelper {
  path?: string;
  /** Set when no candidate exists, or the first existing one is not trusted. */
  problem?: string;
}

/** The first existing candidate; it must also be trusted (no fallback past an untrusted one). */
export function resolveTrustedLinuxHelper(writable: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): ResolvedLinuxHelper {
  const found = linuxHelperCandidates(env).find(exists);
  if (!found) return {};
  const problem = linuxHelperTrustProblem(found, writable);
  return problem ? { problem } : { path: realOrSelf(found) };
}
