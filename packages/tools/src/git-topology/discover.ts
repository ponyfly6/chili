import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseGitConfig, gitConfigKey } from "./config-parser.js";
import {
  GitInspectionError,
  isSameOrInside,
  lstatIfExists,
  readSmallTextFile,
  realpathIfExists,
  statIfExists,
} from "./fs-utils.js";
import type { GitRepositoryLayout, GitTopologyDiagnostic } from "./types.js";

const MAX_POINTER_BYTES = 4_096;
const MAX_CONFIG_BYTES = 1024 * 1024;

export interface DiscoverOptions {
  env?: Readonly<Record<string, string | undefined>>;
}

export interface DiscoveredRepository {
  layout?: GitRepositoryLayout;
  /** The start directory is inside a Git directory (bare repository or `.git/`). */
  insideGitDir?: boolean;
  diagnostics: GitTopologyDiagnostic[];
}

/**
 * Find the repository Git would use for `start` by walking upward, the way
 * setup_git_directory() does, but by reading files only: `.git` directories,
 * `.git` files (`gitdir:` relative to the file's directory), `commondir`
 * (relative to the real gitdir), bare repositories, GIT_CEILING_DIRECTORIES and
 * the filesystem boundary. GIT_DIR/GIT_WORK_TREE of the Host are ignored.
 */
export async function discoverGitRepository(start: string, options: DiscoverOptions = {}): Promise<DiscoveredRepository> {
  const diagnostics: GitTopologyDiagnostic[] = [];
  const origin = (await realpathIfExists(resolve(start))) ?? resolve(start);
  const ceilings = ceilingDirectories(options.env?.GIT_CEILING_DIRECTORIES);
  const acrossFilesystems = /^(?:1|true|yes|on)$/i.test(options.env?.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? "");
  const originDevice = (await statIfExists(origin))?.dev;
  let directory = origin;
  while (true) {
    const dotGit = join(directory, ".git");
    const entry = await lstatIfExists(dotGit);
    if (entry) {
      const target = await statIfExists(dotGit);
      if (target?.isFile()) {
        const layout = await layoutFromGitFile(directory, dotGit, diagnostics);
        return layout ? { layout: { ...layout, enclosesWorkspace: directory !== origin }, diagnostics } : { diagnostics };
      }
      if (target?.isDirectory() && await isGitDirectory(dotGit)) {
        const layout = await layoutFromGitDirectory(directory, dotGit, diagnostics);
        return { layout: { ...layout, enclosesWorkspace: directory !== origin }, diagnostics };
      }
    }
    if (await isGitDirectory(directory)) {
      const gitDir = (await realpathIfExists(directory)) ?? directory;
      const commonDir = await resolveCommonDir(gitDir, diagnostics);
      return {
        insideGitDir: true,
        layout: { kind: "bare", gitDir, commonDir: commonDir.path, verified: commonDir.verified, enclosesWorkspace: directory !== origin },
        diagnostics,
      };
    }
    const parent = dirname(directory);
    if (parent === directory) return { diagnostics };
    // Git never ascends into a ceiling directory.
    if (ceilings.includes(parent)) return { diagnostics };
    if (!acrossFilesystems && originDevice !== undefined) {
      const parentDevice = (await statIfExists(parent))?.dev;
      if (parentDevice !== undefined && parentDevice !== originDevice) return { diagnostics };
    }
    directory = parent;
  }
}

/** Analyze `<worktree>/.git` as found inside the workspace (submodules, nested worktrees). */
export async function layoutForWorktree(worktree: string, diagnostics: GitTopologyDiagnostic[]): Promise<GitRepositoryLayout | undefined> {
  const dotGit = join(worktree, ".git");
  const target = await statIfExists(dotGit);
  if (target?.isFile()) return layoutFromGitFile(worktree, dotGit, diagnostics);
  if (target?.isDirectory() && await isGitDirectory(dotGit)) return layoutFromGitDirectory(worktree, dotGit, diagnostics);
  return undefined;
}

async function layoutFromGitDirectory(worktree: string, dotGit: string, diagnostics: GitTopologyDiagnostic[]): Promise<GitRepositoryLayout> {
  const gitDir = (await realpathIfExists(dotGit)) ?? dotGit;
  const commonDir = await resolveCommonDir(gitDir, diagnostics);
  return {
    kind: "main",
    worktree: (await realpathIfExists(worktree)) ?? worktree,
    dotGit,
    dotGitType: "directory",
    gitDir,
    commonDir: commonDir.path,
    verified: commonDir.verified,
  };
}

async function layoutFromGitFile(
  worktreeInput: string,
  dotGit: string,
  diagnostics: GitTopologyDiagnostic[],
): Promise<GitRepositoryLayout | undefined> {
  const worktree = (await realpathIfExists(worktreeInput)) ?? worktreeInput;
  const text = await readSmallTextFile(dotGit, MAX_POINTER_BYTES);
  const match = text === undefined ? undefined : /^gitdir: (.+?)[ \t\r\n]*$/s.exec(text);
  if (!match?.[1] || match[1].includes("\n")) {
    diagnostics.push({ code: "invalid-gitdir", severity: "warning", path: dotGit, message: `${dotGit} is not a valid gitfile; Git refuses this repository.` });
    return undefined;
  }
  // `gitdir:` is relative to the directory containing the `.git` file.
  const pointer = resolve(dirname(dotGit), match[1]);
  const gitDir = await realpathIfExists(pointer);
  if (!gitDir || !await isGitDirectory(gitDir)) {
    diagnostics.push({ code: "invalid-gitdir", severity: "warning", path: dotGit, message: `${dotGit} points to ${pointer}, which is not a Git directory.` });
    return undefined;
  }
  const commonDirFile = join(gitDir, "commondir");
  if (await lstatIfExists(commonDirFile)) {
    const commonDir = await resolveCommonDir(gitDir, diagnostics);
    // A linked worktree: <common>/worktrees/<id>/gitdir must point back to this `.git` file.
    const backPointer = await readBackPointer(join(gitDir, "gitdir"), gitDir);
    const dotGitReal = (await realpathIfExists(dotGit)) ?? dotGit;
    const parentMatches = (await realpathIfExists(dirname(gitDir))) === join(commonDir.path, "worktrees");
    const verified = commonDir.verified && parentMatches && backPointer === dotGitReal;
    if (!verified) {
      diagnostics.push({
        code: "unverified-pointer", severity: "warning", path: dotGit,
        message: `${dotGit} points to ${gitDir}, but the worktree back-pointer does not confirm it; that Git directory is not writable.`,
      });
    }
    return { kind: "linked-worktree", worktree, dotGit, dotGitType: "file", gitDir, commonDir: commonDir.path, verified };
  }

  // Submodule (or --separate-git-dir): verified only through `core.worktree`
  // pointing back here and the superproject's `modules/` directory.
  const coreWorktree = await readCoreWorktree(gitDir);
  const pointsBack = coreWorktree !== undefined && (await realpathIfExists(resolve(gitDir, coreWorktree))) === worktree;
  const superproject = pointsBack ? await findSuperproject(worktree, gitDir) : undefined;
  const verified = pointsBack && superproject !== undefined;
  if (!verified) {
    diagnostics.push({
      code: "unverified-pointer", severity: "warning", path: dotGit,
      message: `${dotGit} points to ${gitDir}, but no submodule back-pointer and superproject confirm it; that Git directory is not writable.`,
    });
  }
  return {
    kind: "submodule",
    worktree,
    dotGit,
    dotGitType: "file",
    gitDir,
    commonDir: gitDir,
    verified,
    ...(superproject ? { superproject } : {}),
  };
}

/** The nearest enclosing repository must hold this gitdir under its `modules/`. */
async function findSuperproject(worktree: string, gitDir: string): Promise<string | undefined> {
  let directory = dirname(worktree);
  for (let depth = 0; depth < 64; depth += 1) {
    const candidate = await layoutForWorktreeQuiet(directory);
    if (candidate) {
      // Submodule gitdirs live in the superproject's per-worktree or common `modules/`.
      const parents = [join(candidate.gitDir, "modules"), join(candidate.commonDir, "modules")];
      const contained = parents.some((modules) => gitDir !== modules && isSameOrInside(modules, gitDir));
      return contained && candidate.verified ? candidate.worktree : undefined;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}

async function layoutForWorktreeQuiet(directory: string): Promise<GitRepositoryLayout | undefined> {
  const scratch: GitTopologyDiagnostic[] = [];
  try {
    return await layoutForWorktree(directory, scratch);
  } catch (error) {
    if (error instanceof GitInspectionError) return undefined;
    throw error;
  }
}

async function readBackPointer(path: string, gitDir: string): Promise<string | undefined> {
  const text = await readSmallTextFile(path, MAX_POINTER_BYTES);
  const value = text?.trim();
  if (!value) return undefined;
  const absolute = isAbsolute(value) ? value : resolve(gitDir, value);
  return (await realpathIfExists(absolute)) ?? absolute;
}

async function readCoreWorktree(gitDir: string): Promise<string | undefined> {
  const text = await readSmallTextFile(join(gitDir, "config"), MAX_CONFIG_BYTES);
  if (text === undefined) return undefined;
  let value: string | undefined;
  for (const entry of parseGitConfig(text).entries) {
    if (gitConfigKey(entry) === "core.worktree" && entry.value !== null) value = entry.value;
  }
  return value;
}

/** `commondir` is relative to the real gitdir. A main `.git/` with `commondir` is never trusted. */
export async function resolveCommonDir(
  gitDir: string,
  diagnostics: GitTopologyDiagnostic[],
): Promise<{ path: string; verified: boolean; pointer?: string }> {
  const text = await readSmallTextFile(join(gitDir, "commondir"), MAX_POINTER_BYTES);
  const value = text?.trim();
  if (!value) return { path: gitDir, verified: true };
  const pointer = isAbsolute(value) ? value : resolve(gitDir, value);
  const commonDir = await realpathIfExists(pointer);
  if (!commonDir || !await isGitDirectory(commonDir)) {
    diagnostics.push({ code: "invalid-gitdir", severity: "warning", path: join(gitDir, "commondir"), message: `${gitDir}/commondir names ${pointer}, which is not a Git directory.` });
    return { path: pointer, verified: false, pointer };
  }
  if (commonDir === gitDir) {
    diagnostics.push({ code: "pointer-loop", severity: "fatal", path: join(gitDir, "commondir"), message: `${gitDir}/commondir points to itself.` });
    return { path: commonDir, verified: false, pointer };
  }
  // Only a linked worktree's gitdir (<common>/worktrees/<id>) may name a commondir.
  const verified = (await realpathIfExists(dirname(gitDir))) === join(commonDir, "worktrees");
  return { path: commonDir, verified, pointer };
}

/** git/setup.c is_git_directory(): HEAD plus objects/ and refs/ (or a commondir). */
export async function isGitDirectory(path: string): Promise<boolean> {
  const head = await lstatIfExists(join(path, "HEAD"));
  if (!head || !(head.isFile() || head.isSymbolicLink())) return false;
  const commonPointer = await lstatIfExists(join(path, "commondir"));
  let common = path;
  if (commonPointer?.isFile()) {
    const text = (await readSmallTextFile(join(path, "commondir"), MAX_POINTER_BYTES))?.trim();
    if (!text) return false;
    common = isAbsolute(text) ? text : resolve(path, text);
  }
  const [objects, refs] = await Promise.all([statIfExists(join(common, "objects")), statIfExists(join(common, "refs"))]);
  return objects?.isDirectory() === true && refs?.isDirectory() === true;
}

/** Short branch name for `onbranch:` from `<gitDir>/HEAD`. */
export async function currentBranch(gitDir: string): Promise<string | undefined> {
  const head = await readSmallTextFile(join(gitDir, "HEAD"), MAX_POINTER_BYTES).catch((error) => {
    if (error instanceof GitInspectionError) return undefined;
    throw error;
  });
  const match = head === undefined ? undefined : /^ref: refs\/heads\/(.+?)\s*$/.exec(head);
  return match?.[1];
}

function ceilingDirectories(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(process.platform === "win32" ? ";" : ":")
    .filter((entry) => entry && isAbsolute(entry))
    .map((entry) => resolve(entry));
}

export function isDotGitName(name: string): boolean {
  return basename(name) === ".git";
}

export interface GitProjectProbe {
  /** `git rev-parse --show-toplevel`; absent for bare repositories and inside a Git directory. */
  worktree?: string;
  /** `git rev-parse --path-format=absolute --git-common-dir`, canonical. */
  commonDir: string;
}

/**
 * Answer the Host's project-identity questions without executing Git, so a
 * repository's `core.fsmonitor`, hooks or other configuration can never run
 * outside the sandbox. Unreadable layouts are treated as "not a repository".
 */
export async function probeGitProject(start: string, options: DiscoverOptions = {}): Promise<GitProjectProbe | undefined> {
  let discovered: DiscoveredRepository;
  try {
    // Like the `git rev-parse` it replaces, discovery honors the Host's GIT_CEILING_DIRECTORIES.
    discovered = await discoverGitRepository(start, { env: options.env ?? process.env });
  } catch (error) {
    if (error instanceof GitInspectionError) return undefined;
    throw error;
  }
  const layout = discovered.layout;
  if (!layout) return undefined;
  const commonDir = (await realpathIfExists(layout.commonDir).catch(() => undefined)) ?? layout.commonDir;
  return discovered.insideGitDir || !layout.worktree ? { commonDir } : { worktree: layout.worktree, commonDir };
}
