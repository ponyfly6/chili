import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";

/** Share a short file mutation across processes. Busy writers yield to the event loop. */
export async function withFileLock<T>(path: string, operation: (db: Database) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 5_000;
  while (true) {
    signal?.throwIfAborted();
    const db = new Database(path, { create: true });
    try {
      chmodSync(path, 0o600);
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      db.close();
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "SQLITE_BUSY" && code !== "SQLITE_LOCKED") || Date.now() >= deadline) throw error;
      await setTimeout(10, undefined, { signal });
      continue;
    }
    try {
      const result = operation(db);
      const value = result instanceof Promise ? await result : result;
      db.exec("COMMIT");
      return value;
    } finally {
      db.close(); // SQLite rolls back any uncommitted transaction.
    }
  }
}
