import type { Stats } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export class GitInspectionError extends Error {
  constructor(readonly path: string, readonly code: string | undefined, message: string) {
    super(message);
  }
}

export function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function lstatIfExists(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw inspectionError(path, error);
  }
}

export async function statIfExists(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw inspectionError(path, error);
  }
}

export async function realpathIfExists(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw inspectionError(path, error);
  }
}

/** Canonical path of an existing object, or the canonical parent plus the missing tail. */
export async function canonicalPathAllowMissing(path: string): Promise<string> {
  const absolute = resolve(path);
  const existing = await realpathIfExists(absolute);
  if (existing !== undefined) return existing;
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  // A dangling symlink is not "missing"; refuse to guess where it points.
  const entry = await lstatIfExists(absolute);
  if (entry?.isSymbolicLink()) {
    throw new GitInspectionError(absolute, "ENOENT", `Cannot resolve dangling symbolic link: ${absolute}`);
  }
  return resolve(await canonicalPathAllowMissing(parent), relative(parent, absolute));
}

/** Read a bounded text file; `undefined` when it does not exist. */
export async function readSmallTextFile(path: string, maxBytes: number): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw inspectionError(path, error);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new GitInspectionError(path, "EISDIR", `Expected a regular file: ${path}`);
    if (info.size > maxBytes) {
      throw new GitInspectionError(path, "EFBIG", `File exceeds ${maxBytes} bytes: ${path}`);
    }
    const buffer = Buffer.alloc(Math.min(info.size, maxBytes) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) throw new GitInspectionError(path, "EFBIG", `File exceeds ${maxBytes} bytes: ${path}`);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch (error) {
    if (error instanceof GitInspectionError) throw error;
    throw inspectionError(path, error);
  } finally {
    await handle.close();
  }
}

export function inspectionError(path: string, error: unknown): GitInspectionError {
  if (error instanceof GitInspectionError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new GitInspectionError(path, errorCode(error), `Cannot inspect ${path}: ${message}`);
}

export function isSameOrInside(root: string, target: string, caseInsensitive = false): boolean {
  const left = caseInsensitive ? root.toLowerCase() : root;
  const right = caseInsensitive ? target.toLowerCase() : target;
  const rel = relative(left, right);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function identityKey(info: Pick<Stats, "dev" | "ino">): string {
  return `${info.dev}:${info.ino}`;
}

/** Detect whether `directory` (an existing canonical path) lives on a case-insensitive volume. */
export async function isCaseInsensitiveDirectory(directory: string): Promise<boolean> {
  for (let index = directory.length - 1; index >= 0; index -= 1) {
    const character = directory[index]!;
    if (!/[A-Za-z]/.test(character)) continue;
    const toggled = character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase();
    const variant = `${directory.slice(0, index)}${toggled}${directory.slice(index + 1)}`;
    try {
      const [original, alias] = await Promise.all([stat(directory), stat(variant)]);
      return original.dev === alias.dev && original.ino === alias.ino;
    } catch (error) {
      if (isMissing(error)) return false;
      throw inspectionError(variant, error);
    }
  }
  return false;
}
