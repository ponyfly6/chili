import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import type { SessionId } from "@chili/protocol";

/**
 * Durable records of sandboxed launches that hold a lease (design §5.2): one
 * file per lease under `<CHILI_HOME>/run/leases/` (protected in every sandbox
 * policy), removed when the tree has ended and its forwarding, ACL and temp
 * directory are released.
 *
 * Records never authorize anything and never name a PID to signal: a Host's
 * process guardians end its trees when the Host exits, even abnormally. A PID
 * only tells whether the recording Host has ended. After a restart, a record of
 * an ended Host may delete exactly the private temp directory that Host created:
 * a real directory (never a symlink) directly under an allowed temp root, named
 * like one, with the recorded device and inode. Anything else is left alone.
 */
export interface ProcessLeaseRecord {
  leaseId: string;
  hostPid: number;
  rootSessionId: SessionId;
  actorSessionId: SessionId;
  /** Host-created private temp directory of the launch (`chili-sandbox-*`). */
  privateTmp?: string;
  privateTmpIdentity?: { dev: number; ino: number };
  startedAt: number;
}

const LEASE_ID = /^lease_[A-Za-z0-9_-]{1,128}$/;
const RECORD_NAME = /^(\d{1,10})-(lease_[A-Za-z0-9_-]{1,128})\.json$/;
const PRIVATE_TMP_NAME = /^chili-sandbox-[A-Za-z0-9]{6}$/;
const MAX_RECORD_BYTES = 8_192;

export class ProcessLeaseRecords {
  private readonly tempRoots: ReadonlySet<string>;

  constructor(private readonly directory: string, options: { tempRoots?: readonly string[] } = {}) {
    this.tempRoots = new Set((options.tempRoots ?? []).map((root) => normalize(root)));
  }

  /** Records an active lease; the returned function releases it (idempotent). */
  open(record: Omit<ProcessLeaseRecord, "hostPid" | "startedAt">): () => void {
    let file: string | undefined;
    try {
      if (!LEASE_ID.test(record.leaseId)) throw new Error("invalid lease id");
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      file = join(this.directory, `${process.pid}-${record.leaseId}.json`);
      writeFileSync(file, JSON.stringify({ ...record, hostPid: process.pid, startedAt: Date.now() } satisfies ProcessLeaseRecord),
        { flag: "wx", mode: 0o600 });
    } catch {
      // Best effort: the record only helps clean up after a crash.
      file = undefined;
    }
    let released = false;
    return () => {
      if (released || !file) return;
      released = true;
      try { rmSync(file, { force: true }); } catch { /* Reclaimed after the next restart. */ }
    };
  }

  /** Leases recorded by this Host that have not been released. */
  active(): ProcessLeaseRecord[] {
    return this.read().filter(({ record }) => record.hostPid === process.pid).map(({ record }) => record);
  }

  /**
   * On Host start: releases what leases of ended Hosts left behind. Their
   * process trees ended with their guardians; old PIDs are never signaled.
   */
  async reclaimOrphans(): Promise<ProcessLeaseRecord[]> {
    const orphans = this.read().filter(({ record }) => record.hostPid !== process.pid && !isAlive(record.hostPid));
    for (const { record, file } of orphans) {
      if (record.privateTmp && record.privateTmpIdentity && await this.isOwnPrivateTmp(record.privateTmp, record.privateTmpIdentity)) {
        // fs.rm unlinks symlinks inside instead of following them.
        await rm(record.privateTmp, { recursive: true, force: true }).catch(() => undefined);
      }
      try { rmSync(file, { force: true }); } catch { /* Retried next start. */ }
    }
    return orphans.map(({ record }) => record);
  }

  private async isOwnPrivateTmp(path: string, identity: { dev: number; ino: number }): Promise<boolean> {
    if (!isAbsolute(path) || normalize(path) !== path || !PRIVATE_TMP_NAME.test(basename(path))) return false;
    if (!this.tempRoots.has(dirname(path))) return false;
    const stat = await lstat(path).catch(() => undefined);
    return stat !== undefined && stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === identity.dev && stat.ino === identity.ino;
  }

  private read(): Array<{ record: ProcessLeaseRecord; file: string }> {
    let names: string[] = [];
    try { names = readdirSync(this.directory); } catch { return []; }
    return names.flatMap((name) => {
      const match = RECORD_NAME.exec(name);
      if (!match) return [];
      const file = join(this.directory, name);
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return [];
        const record = parseRecord(JSON.parse(readFileSync(file, "utf8")));
        // The file name and its content must agree; a mismatch is never trusted.
        return record && record.hostPid === Number(match[1]) && record.leaseId === match[2] ? [{ record, file }] : [];
      } catch { return []; }
    });
  }
}

function parseRecord(value: unknown): ProcessLeaseRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const identity = record.privateTmpIdentity as Record<string, unknown> | undefined;
  const ok = typeof record.leaseId === "string" && LEASE_ID.test(record.leaseId)
    && Number.isSafeInteger(record.hostPid) && (record.hostPid as number) > 0
    && typeof record.rootSessionId === "string" && typeof record.actorSessionId === "string"
    && Number.isFinite(record.startedAt)
    && (record.privateTmp === undefined || typeof record.privateTmp === "string")
    && (identity === undefined || (typeof identity === "object" && Number.isSafeInteger(identity.dev) && Number.isSafeInteger(identity.ino)));
  if (!ok) return undefined;
  return {
    leaseId: record.leaseId as string, hostPid: record.hostPid as number,
    rootSessionId: record.rootSessionId as SessionId, actorSessionId: record.actorSessionId as SessionId,
    ...(typeof record.privateTmp === "string" ? { privateTmp: record.privateTmp } : {}),
    ...(identity ? { privateTmpIdentity: { dev: identity.dev as number, ino: identity.ino as number } } : {}),
    startedAt: record.startedAt as number,
  };
}

export function processLeaseDirectory(chiliHome: string): string {
  return join(chiliHome, "run", "leases");
}

/** PID used only to decide that the recording Host has ended; never signaled. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}
