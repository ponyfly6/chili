import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { DesktopRequest } from "../shared/contracts.js";

// Darwin's O_NOFOLLOW_ANY is not exposed by Node's fs.constants. Unlike
// O_NOFOLLOW, it rejects symlinks in every component of the canonical path.
// The two flags cannot be combined on Darwin (the kernel returns EINVAL).
export const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

export function isWithinProject(root: string, path: string): boolean {
  const remainder = relative(root, path);
  return remainder !== "" && remainder !== ".." && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder);
}

export async function projectFileUrl(workspace: string, request: Extract<DesktopRequest, { type: "project.openFile" }>): Promise<string> {
  const root = await realpath(workspace);
  const target = resolve(root, request.path);
  if (!isAbsolute(request.path) && !isWithinProject(root, target)) throw new Error("File is outside the project");
  const canonical = await realpath(target);
  if (!isWithinProject(root, canonical)) throw new Error("File is outside the project");
  if (/\p{Cc}/u.test(canonical)) throw new Error("Invalid project file path");
  if (!(await stat(canonical)).isFile()) throw new Error("Choose a regular file");
  const encoded = canonical.split(sep).map(encodeURIComponent).join("/");
  return `${request.app}://file${encoded}${request.line === undefined ? "" : `:${request.line}`}`;
}
