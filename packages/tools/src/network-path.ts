import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Network filesystems carry a network effect (design §2.1 "读": network mounts
 * and UNC paths are accounted separately). File tools mark them and, in this
 * release, refuse them instead of treating them as local disk.
 */
const NETWORK_FILESYSTEM_TYPES = new Set([
  "nfs", "nfs4", "smbfs", "smb", "smb2", "smb3", "cifs", "afpfs", "webdav", "davfs", "fuse.sshfs", "sshfs",
  "9p", "ceph", "glusterfs", "fuse.glusterfs", "afs", "lustre", "gpfs", "fuse.rclone", "ftp",
]);
const MOUNT_TABLE_TTL_MS = 30_000;

let mountTable: { loadedAt: number; mounts: Promise<Array<{ mountPoint: string; type: string }>> } | undefined;

/** UNC syntax (`\\\\server\\share`, `//server/share`, `\\\\?\\UNC\\...`). POSIX treats `//x` as `/x`. */
export function isUncPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return false;
  if (/^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(path)) return true;
  return /^[\\/]{2}[^\\/?.][^\\/]*[\\/][^\\/]+/.test(path);
}

/** Whether `canonicalPath` (an absolute, symlink-free path) lives on a network filesystem. */
export async function isNetworkPath(canonicalPath: string): Promise<boolean> {
  if (isUncPath(canonicalPath)) return true;
  if (!isAbsolute(canonicalPath) || process.platform === "win32") return false;
  const mounts = await currentMounts();
  let best: { mountPoint: string; type: string } | undefined;
  for (const mount of mounts) {
    if (!isSameOrInside(mount.mountPoint, canonicalPath)) continue;
    if (!best || mount.mountPoint.length > best.mountPoint.length) best = mount;
  }
  return best !== undefined && NETWORK_FILESYSTEM_TYPES.has(best.type.toLowerCase());
}

/** For tests: forget the cached mount table. */
export function resetNetworkPathCache(): void {
  mountTable = undefined;
}

async function currentMounts(): Promise<Array<{ mountPoint: string; type: string }>> {
  const now = Date.now();
  if (!mountTable || now - mountTable.loadedAt > MOUNT_TABLE_TTL_MS) {
    mountTable = { loadedAt: now, mounts: loadMounts().catch(() => []) };
  }
  return mountTable.mounts;
}

async function loadMounts(): Promise<Array<{ mountPoint: string; type: string }>> {
  if (process.platform === "linux") {
    // mountinfo: "id parent major:minor root mountpoint options ... - fstype source superoptions"
    const text = await readFile("/proc/self/mountinfo", "utf8");
    return text.split("\n").flatMap((line) => {
      const separator = line.indexOf(" - ");
      if (separator < 0) return [];
      const fields = line.slice(0, separator).split(" ");
      const type = line.slice(separator + 3).split(" ")[0];
      const mountPoint = fields[4];
      return mountPoint && type ? [{ mountPoint: unescapeMountPath(mountPoint), type }] : [];
    });
  }
  if (process.platform === "darwin" || process.platform === "freebsd" || process.platform === "openbsd") {
    // A fixed system binary that reads the kernel mount table; no repository code runs.
    const { stdout } = await execFileAsync("/sbin/mount", [], { timeout: 2_000, maxBuffer: 1_000_000, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
    return stdout.split("\n").flatMap((line) => {
      const match = / on (\/.*) \(([^,()]+)(?:,[^()]*)?\)$/.exec(line);
      return match ? [{ mountPoint: match[1]!, type: match[2]! }] : [];
    });
  }
  return [];
}

function unescapeMountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function isSameOrInside(root: string, path: string): boolean {
  const normalizedRoot = resolve(root);
  if (normalizedRoot === path) return true;
  return path.startsWith(normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`);
}
