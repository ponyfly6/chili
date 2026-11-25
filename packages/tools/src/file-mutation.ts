import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { recordOwnedFileVersion } from "./file-operation-lock.js";

/** Last comparison before mutation. The caller must also hold its cooperative lock. */
export async function assertFileTextUnchanged(path: string, expected: string): Promise<void> {
  const current = await readFile(path, "utf8");
  if (current !== expected) {
    throw new Error(`File changed before modification: ${path}. Read it again before modifying.`);
  }
}

/**
 * Write `content` to `path` without ever modifying an existing inode in place
 * (design §4.2): a file that is a hard link of something outside the authorized
 * directory keeps its other links' content and attributes. Existing files are
 * replaced by a new inode written in the same directory and an atomic rename
 * of the directory entry after the target is verified; new files are created
 * exclusively so a racing link or file is never overwritten.
 */
export async function writeFileTextIfUnchanged(
  path: string, content: string, expected: string | undefined, authorize?: () => Promise<void>,
): Promise<void> {
  if (expected === undefined) {
    await authorize?.();
    // A file created after the absence check must never be silently overwritten.
    await writeFile(path, content, { encoding: "utf8", flag: "wx" });
  } else {
    await replaceFileText(path, content, expected, authorize);
  }
  await recordOwnedFileVersion(path, createHash("sha256").update(content, "utf8").digest("hex"));
}

async function replaceFileText(path: string, content: string, expected: string, authorize?: () => Promise<void>): Promise<void> {
  const before = await lstat(path);
  if (!before.isFile()) throw new Error(`Direct writes only replace regular files: ${path}`);
  // Replacing the directory entry must not bypass the file's own write permission.
  await access(path, constants.W_OK);
  await assertFileTextUnchanged(path, expected);
  const temporary = join(dirname(path), `.${basename(path)}.chili-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  let replaced = false;
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(before.mode & 0o777);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await authorize?.();
    const current = await lstat(path);
    if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino) {
      throw new Error(`File changed before modification: ${path}. Read it again before modifying.`);
    }
    await assertFileTextUnchanged(path, expected);
    await rename(temporary, path);
    replaced = true;
  } finally {
    if (!replaced) await rm(temporary, { force: true });
  }
}
