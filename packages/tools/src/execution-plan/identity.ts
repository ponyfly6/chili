import { lstat } from "node:fs/promises";
import { dirname, relative } from "node:path";
import type { SandboxObjectIdentity, SandboxWriteTarget } from "../sandbox/contract.js";

/**
 * The identity a write approval binds to: dev+ino of an existing object, or the
 * nearest existing parent's dev+ino plus the missing names (design §2.1).
 */
export async function objectIdentity(path: string): Promise<SandboxObjectIdentity> {
  try {
    const info = await lstat(path);
    const type = info.isFile() ? "file" : info.isDirectory() ? "directory" : info.isSymbolicLink() ? "symlink" : "other";
    return { state: "existing", dev: info.dev, ino: info.ino, nlink: info.nlink, type };
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  let parent = dirname(path);
  while (true) {
    try {
      const info = await lstat(parent);
      return { state: "pending", parent: { path: parent, dev: info.dev, ino: info.ino }, remaining: relative(parent, path).split("/") };
    } catch (error) {
      if (!isMissing(error) || dirname(parent) === parent) throw error;
      parent = dirname(parent);
    }
  }
}

/** Same object: dev/ino/type for existing objects; same real parent and names for pending ones. */
export function sameObjectIdentity(left: SandboxObjectIdentity, right: SandboxObjectIdentity): boolean {
  if (left.state === "existing" && right.state === "existing") return left.dev === right.dev && left.ino === right.ino && left.type === right.type;
  if (left.state === "pending" && right.state === "pending") {
    return left.parent.dev === right.parent.dev && left.parent.ino === right.parent.ino
      && left.parent.path === right.parent.path && left.remaining.join("/") === right.remaining.join("/");
  }
  return false;
}

export async function withObjectIdentities(targets: readonly SandboxWriteTarget[]): Promise<SandboxWriteTarget[]> {
  return Promise.all(targets.map(async (target) => ({ ...target, identity: await objectIdentity(target.path) })));
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}
