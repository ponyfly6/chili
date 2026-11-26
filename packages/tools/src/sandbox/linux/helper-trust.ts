/**
 * Where the Linux helper may come from, and when it is trusted.
 *
 * The helper's outer stage runs on the host, outside the sandbox, so a helper
 * binary a sandboxed command could have written would be an escape. Write
 * roots belong to one launch, but every session's sandbox can write its own
 * workspace, so "not inside *this* launch's roots" is not enough for a binary
 * that lives in some workspace (for example the cargo `target/` directory of a
 * Chili checkout while Chili develops itself). Therefore the helper is only
 * taken from install locations no sandbox writes: the Host-provided
 * `$CHILI_LINUX_SANDBOX_HELPER`, next to the chili executable, or
 * `$CHILI_HOME/bin`. A development build is used only when that variable
 * names it explicitly. Every candidate must also pass
 * `linuxHelperTrustProblem`, and the backend pins its identity.
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";

export const LINUX_SANDBOX_HELPER_ENV = "CHILI_LINUX_SANDBOX_HELPER";
export const LINUX_SANDBOX_HELPER_NAME = "chili-linux-sandbox";

export function chiliHomeBin(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CHILI_HOME || join(homedir(), ".chili"), "bin");
}

/**
 * Candidate locations in order: `$CHILI_LINUX_SANDBOX_HELPER` alone when set
 * (by whoever starts the Host, never by a tool call; the only way to use a
 * cargo build), otherwise next to the running executable (the packaged CLI),
 * then `$CHILI_HOME/bin`.
 */
export function linuxHelperCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const fromEnv = env[LINUX_SANDBOX_HELPER_ENV];
  if (fromEnv) return [resolve(fromEnv)];
  return [join(dirname(process.execPath), LINUX_SANDBOX_HELPER_NAME), join(chiliHomeBin(env), LINUX_SANDBOX_HELPER_NAME)];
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
  // A symlink on the way can be retargeted by whoever owns it; only root's
  // (merged-/usr style links) are accepted.
  const absolute = resolve(path);
  for (let prefix = parse(absolute).root, rest = absolute.slice(prefix.length).split(sep).filter(Boolean); rest.length > 0;) {
    prefix = join(prefix, rest.shift()!);
    const link = lstatSync(prefix);
    if (link.isSymbolicLink() && link.uid !== 0) return `the helper path ${absolute} goes through a symlink (${prefix}) not owned by root`;
  }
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
    if (within(resolved, real)) {
      if (real.includes(`${sep}node_modules${sep}`)) {
        return `the helper ${real} comes from a local npm install inside ${resolved}, which sandboxed commands can write; install Chili globally (npm install -g usechili) or put the helper in ${chiliHomeBin()}`;
      }
      return `the helper ${real} is inside ${resolved}, which sandboxed commands can write; install it to ${chiliHomeBin()} (or next to the chili executable) instead`;
    }
  }
  return undefined;
}

/** What the backend pins after the first successful check: a replaced binary no longer matches. */
export interface LinuxHelperIdentity {
  path: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export function linuxHelperIdentity(path: string): LinuxHelperIdentity {
  const real = realpathSync(path);
  const info = statSync(real);
  return { path: real, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs };
}

export function sameLinuxHelperIdentity(left: LinuxHelperIdentity, right: LinuxHelperIdentity): boolean {
  return left.path === right.path && left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;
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
