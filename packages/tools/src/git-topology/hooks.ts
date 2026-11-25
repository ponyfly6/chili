import { opendir, readlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { lastEffective, type LoadedGitConfig } from "./config-loader.js";
import { GitInspectionError, inspectionError, lstatIfExists, readSmallTextFile } from "./fs-utils.js";
import type { GitHooksResolution, GitRepositoryLayout, GitTopologyDiagnostic } from "./types.js";

const MAX_HOOK_ENTRIES = 512;
const MAX_HOOK_SCRIPT_BYTES = 64 * 1024;

/** Config files read by hook managers whose generated hooks forward into the working tree. */
const LEFTHOOK_ENTRY_POINTS = ["lefthook.yml", ".lefthook.yml", "lefthook.yaml", ".lefthook.yaml", "lefthook-local.yml", ".lefthook-local.yml", ".lefthook"];
const PRE_COMMIT_ENTRY_POINTS = [".pre-commit-config.yaml", ".pre-commit-config.yml"];

export interface HooksInput {
  layout: GitRepositoryLayout;
  config: LoadedGitConfig;
  homeDir: string;
  /** Every working-tree root that shares this configuration (main and linked worktrees). */
  worktreeRoots: readonly string[];
}

/**
 * Resolve the hooks directory Git runs for this worktree, plus every location
 * that must stay protected: the default `<common>/hooks`, all `core.hooksPath`
 * candidates (relative paths resolve against each worktree root, where Git runs
 * hooks), husky directories, and entry points reached through recognized
 * forwarders or hook symlinks.
 */
export async function resolveHooks(input: HooksInput, diagnostics: GitTopologyDiagnostic[]): Promise<GitHooksResolution> {
  const { layout, config } = input;
  const defaultDir = join(layout.commonDir, "hooks");
  const effective = lastEffective(config.entries, "core.hookspath");
  const ownRoot = layout.worktree ?? layout.gitDir;
  const effectiveDir = effective?.value ? resolveHooksPath(effective.value, ownRoot, input.homeDir) : defaultDir;
  const protectedDirs = new Set<string>([defaultDir, effectiveDir]);
  for (const entry of config.entries) {
    if (entry.key !== "core.hookspath" || !entry.value) continue;
    for (const root of new Set([ownRoot, ...input.worktreeRoots])) {
      protectedDirs.add(resolveHooksPath(entry.value, root, input.homeDir));
    }
  }

  const entryPoints = new Set<string>();
  const roots = layout.worktree ? new Set([layout.worktree, ...input.worktreeRoots]) : new Set<string>();
  for (const root of roots) {
    const husky = join(root, ".husky");
    if (await lstatIfExists(husky)) protectedDirs.add(husky);
  }
  for (const directory of [...protectedDirs]) {
    // husky v9 points core.hooksPath at `.husky/_`; its forwarders run `.husky/<hook>`.
    const huskyRoot = enclosingHuskyRoot(directory);
    if (huskyRoot) protectedDirs.add(huskyRoot);
  }
  for (const directory of [...protectedDirs]) {
    for (const forwarded of await forwardedEntryPoints(directory, [...roots], diagnostics)) entryPoints.add(forwarded);
  }
  return {
    effectiveDir,
    ...(effective ? { hooksPath: effective } : {}),
    protectedDirs: [...protectedDirs].sort(),
    entryPoints: [...entryPoints].sort(),
  };
}

export function resolveHooksPath(value: string, root: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return join(homeDir, value.slice(2));
  return isAbsolute(value) ? resolve(value) : resolve(root, value);
}

function enclosingHuskyRoot(directory: string): string | undefined {
  const parts = directory.split(sep);
  const index = parts.lastIndexOf(".husky");
  return index > 0 ? parts.slice(0, index + 1).join(sep) : undefined;
}

async function forwardedEntryPoints(
  directory: string,
  worktreeRoots: readonly string[],
  diagnostics: GitTopologyDiagnostic[],
): Promise<string[]> {
  const info = await lstatIfExists(directory);
  if (!info?.isDirectory()) return [];
  const found = new Set<string>();
  let handle;
  try {
    handle = await opendir(directory);
  } catch (error) {
    throw inspectionError(directory, error);
  }
  let count = 0;
  // Async iteration closes the directory handle, including on early exit.
  for await (const entry of handle) {
    count += 1;
    if (count > MAX_HOOK_ENTRIES) {
      diagnostics.push({ code: "scale-limit", severity: "fatal", path: directory, message: `Hooks directory ${directory} has more than ${MAX_HOOK_ENTRIES} entries.` });
      break;
    }
    const path = join(directory, entry.name);
    const entryInfo = await lstatIfExists(path);
    if (!entryInfo) continue;
    if (entryInfo.isSymbolicLink()) {
      // The link target is the code Git actually runs.
      const target = await readlink(path).catch((error) => { throw inspectionError(path, error); });
      found.add(resolve(dirname(path), target));
      continue;
    }
    if (!entryInfo.isFile() || entryInfo.size > MAX_HOOK_SCRIPT_BYTES) continue;
    let script: string | undefined;
    try {
      script = await readSmallTextFile(path, MAX_HOOK_SCRIPT_BYTES);
    } catch (error) {
      if (error instanceof GitInspectionError && error.code === "EFBIG") continue;
      throw error;
    }
    if (!script) continue;
    for (const root of worktreeRoots) {
      if (/husky\.sh|\.husky\/|\/_\/h["'\s]|husky/.test(script)) found.add(join(root, ".husky"));
      if (/File generated by pre-commit|pre_commit|pre-commit\.com/.test(script)) {
        for (const name of PRE_COMMIT_ENTRY_POINTS) found.add(join(root, name));
      }
      if (/lefthook/i.test(script)) {
        for (const name of LEFTHOOK_ENTRY_POINTS) found.add(join(root, name));
      }
    }
  }
  return [...found].filter((path) => basename(path).length > 0);
}
