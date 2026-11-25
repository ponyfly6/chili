import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SessionId } from "@chili/protocol";

/**
 * Durable records of sandboxed launches that hold a lease (design §5.2): one
 * file per lease under `<CHILI_HOME>/run/leases/`, removed when the tree has
 * ended and its forwarding, ACL and temp directory are released.
 *
 * Records never authorize anything and never name a PID to signal: a Host's
 * process guardians end its trees when the Host exits, even abnormally. After
 * a restart, records of Hosts that no longer run only point at what is left to
 * delete (the private temp directory).
 */
export interface ProcessLeaseRecord {
  leaseId: string;
  hostPid: number;
  rootSessionId: SessionId;
  actorSessionId: SessionId;
  /** Host-created private temp directory of the launch (`chili-sandbox-*`). */
  privateTmp?: string;
  startedAt: number;
}

export class ProcessLeaseRecords {
  constructor(private readonly directory: string) {}

  /** Records an active lease; the returned function releases it (idempotent). */
  open(record: Omit<ProcessLeaseRecord, "hostPid" | "startedAt">): () => void {
    let file: string | undefined;
    try {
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
    return this.read().filter((record) => record.hostPid === process.pid);
  }

  /**
   * On Host start: releases what leases of exited Hosts left behind. Their
   * process trees ended with their guardians; old PIDs are never signaled.
   */
  async reclaimOrphans(): Promise<ProcessLeaseRecord[]> {
    const orphans = this.read().filter((record) => record.hostPid !== process.pid && !isAlive(record.hostPid));
    for (const record of orphans) {
      const tmp = record.privateTmp;
      if (tmp && basename(tmp).startsWith("chili-sandbox-") && basename(dirname(tmp)) !== "") {
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      }
      try { rmSync(join(this.directory, `${record.hostPid}-${record.leaseId}.json`), { force: true }); } catch { /* Retried next start. */ }
    }
    return orphans;
  }

  private read(): ProcessLeaseRecord[] {
    let names: string[] = [];
    try { names = readdirSync(this.directory); } catch { return []; }
    return names.flatMap((name) => {
      if (!/^\d+-lease_[A-Za-z0-9_-]+\.json$/.test(name)) return [];
      try {
        const record = JSON.parse(readFileSync(join(this.directory, name), "utf8")) as ProcessLeaseRecord;
        return typeof record.leaseId === "string" && Number.isInteger(record.hostPid) ? [record] : [];
      } catch { return []; }
    });
  }
}

export function processLeaseDirectory(chiliHome: string): string {
  return join(chiliHome, "run", "leases");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}
