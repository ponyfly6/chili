import { realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SYSTEM_ROOTS, type HardDenyContext, type WorkspaceBreadth } from "@chili/tools";

/** macOS keeps user data on a separate volume reached through firmlinks. */
const DATA_VOLUME = "/System/Volumes/Data";

/**
 * Whether a workspace is the home directory, one of its ancestors, or a system
 * root — decided by object identity (dev/ino of the real directory), so
 * firmlinks, the macOS data-volume alias and Linux bind mounts cannot hide it.
 */
export async function workspaceBreadth(workspace: string, hardDeny: HardDenyContext): Promise<WorkspaceBreadth> {
  const target = await identity(workspace);
  if (!target) return "ordinary";
  const homes = new Set<string>();
  const ancestors = new Set<string>();
  for (const home of new Set([hardDeny.homeDirectory, ...(hardDeny.homeAliases ?? []),
    ...(hardDeny.username ? [`/Users/${hardDeny.username}`, `/home/${hardDeny.username}`] : [])])) {
    for (const spelling of await spellings(home)) {
      const key = await identity(spelling);
      if (!key) continue;
      homes.add(key);
      for (let parent = dirname(spelling); ; parent = dirname(parent)) {
        const parentKey = await identity(parent);
        if (parentKey) ancestors.add(parentKey);
        if (parent === dirname(parent)) break;
      }
    }
  }
  if (homes.has(target)) return "home";
  if (ancestors.has(target)) return "home-ancestor";
  for (const root of SYSTEM_ROOTS) {
    for (const spelling of [root, join(DATA_VOLUME, root)]) {
      if ((await identity(spelling)) === target) return "system-root";
    }
  }
  return "ordinary";
}

/** The path, its realpath, and its macOS data-volume spelling. */
async function spellings(path: string): Promise<string[]> {
  const real = await realpath(path).catch(() => undefined);
  return [...new Set([path, ...(real ? [real] : []), join(DATA_VOLUME, path), ...(real ? [join(DATA_VOLUME, real)] : [])])];
}

async function identity(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    return info.isDirectory() ? `${info.dev}:${info.ino}` : undefined;
  } catch {
    return undefined;
  }
}
