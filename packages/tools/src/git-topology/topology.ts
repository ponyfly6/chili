import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { opendir, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { SandboxProtectedObject, SandboxWriteTarget } from "../sandbox/contract.js";
import { loadGitConfig, type GitConfigEnvironment, type LoadedGitConfig } from "./config-loader.js";
import { gitConfigKey, parseGitConfig } from "./config-parser.js";
import { currentBranch, discoverGitRepository, isGitDirectory, layoutForWorktree } from "./discover.js";
import {
  canonicalPathAllowMissing,
  GitInspectionError,
  identityKey,
  inspectionError,
  isCaseInsensitiveDirectory,
  isSameOrInside,
  lstatIfExists,
  readSmallTextFile,
  realpathIfExists,
  statIfExists,
} from "./fs-utils.js";
import { resolveHooks } from "./hooks.js";
import type {
  GitRepositoryLayout,
  GitRepositoryTopology,
  GitTopology,
  GitTopologyDiagnostic,
} from "./types.js";

/** Workspace-root directories that direct tools and sandboxed processes never write by default (§4.1). */
export const AGENT_METADATA_DIRECTORIES = [".chili", ".agents", ".codex"] as const;

/** Display list of Git working data that stays writable inside a verified Git directory. */
export const GIT_WORKING_DATA = {
  /** Lives in the per-worktree `$GIT_DIR`. */
  perWorktree: ["index", "index.lock", "HEAD", "HEAD.lock", "ORIG_HEAD", "FETCH_HEAD", "MERGE_HEAD", "COMMIT_EDITMSG", "logs/HEAD", "rebase-merge/", "rebase-apply/", "sequencer/"],
  /** Lives in the shared `$GIT_COMMON_DIR`. */
  common: ["objects/", "refs/", "logs/refs/", "packed-refs", "packed-refs.lock", "refs/stash"],
} as const;

export interface GitTopologyLimits {
  maxRepositories: number;
  maxLinkedWorktrees: number;
  maxModuleDirectories: number;
  maxProtectedTreeEntries: number;
  maxProtectedSymlinkTargets: number;
}

const DEFAULT_LIMITS: GitTopologyLimits = {
  maxRepositories: 256,
  maxLinkedWorktrees: 256,
  maxModuleDirectories: 1_024,
  maxProtectedTreeEntries: 100_000,
  maxProtectedSymlinkTargets: 4_096,
};

const MAX_POINTER_BYTES = 4_096;
const MAX_GITMODULES_BYTES = 1024 * 1024;

/** Per-workspace quarantine counter, mixed into every topology version (defect D5). */
const quarantineEpochs = new Map<string, number>();

/**
 * A Host quarantined a Git pointer or config file that a sandboxed process
 * created under this workspace. Bumps the workspace's Git topology version,
 * so anything bound to the old version is invalidated.
 */
export function bumpGitTopologyEpoch(workspace: string): number {
  let key = workspace;
  try { key = realpathSync.native(workspace); } catch { /* keep the given path */ }
  const next = (quarantineEpochs.get(key) ?? 0) + 1;
  quarantineEpochs.set(key, next);
  return next;
}

export interface ResolveGitTopologyOptions {
  workspace: string;
  /** Host-verified home directory (defaults to the OS account's home). */
  homeDir?: string;
  /** Host environment for GIT_CONFIG_*, XDG_CONFIG_HOME, GIT_CEILING_DIRECTORIES. */
  env?: Readonly<Record<string, string | undefined>>;
  systemConfigPaths?: readonly string[];
  limits?: Partial<GitTopologyLimits>;
}

/**
 * Compute the Git write boundary for a Host-verified workspace (design §4.1)
 * without executing Git or repository code. Shared by the direct file tools and
 * every sandbox backend.
 */
export async function resolveGitTopology(options: ResolveGitTopologyOptions): Promise<GitTopology> {
  const workspace = await realpath(resolve(options.workspace));
  const builder = new TopologyBuilder(workspace, {
    homeDir: options.homeDir ?? homedir(),
    env: options.env ?? process.env,
    ...(options.systemConfigPaths ? { systemConfigPaths: options.systemConfigPaths } : {}),
  }, { ...DEFAULT_LIMITS, ...options.limits });
  return builder.build();
}

class TopologyBuilder {
  private readonly diagnostics: GitTopologyDiagnostic[] = [];
  private readonly protectedObjects = new Map<string, SandboxProtectedObject>();
  private readonly writeRoots = new Map<string, SandboxWriteTarget>();
  private readonly identities = new Set<string>();
  private readonly versionParts: unknown[] = [];
  private readonly repositories: GitRepositoryTopology[] = [];
  private caseInsensitive = false;
  private treeEntries = 0;
  private symlinkTargets = 0;

  constructor(
    private readonly workspace: string,
    private readonly environment: GitConfigEnvironment,
    private readonly limits: GitTopologyLimits,
  ) {}

  async build(): Promise<GitTopology> {
    this.caseInsensitive = await isCaseInsensitiveDirectory(this.workspace).catch(() => false);
    try {
      await this.collect();
    } catch (error) {
      if (!(error instanceof GitInspectionError)) throw error;
      this.fatal("inspection-failed", error.path, `Cannot safely inspect protected workspace metadata at ${error.path}: ${error.message}`);
    }
    const protectedObjects = [...this.protectedObjects.values()].sort((left, right) => left.path.localeCompare(right.path));
    const writeRoots = [...this.writeRoots.values()].sort((left, right) => left.path.localeCompare(right.path));
    const protectedAncestors = this.ancestorsOf(protectedObjects, writeRoots);
    const ok = !this.diagnostics.some((diagnostic) => diagnostic.severity === "fatal");
    const version = createHash("sha256").update(JSON.stringify({
      workspace: this.workspace,
      quarantineEpoch: quarantineEpochs.get(this.workspace) ?? 0,
      parts: this.versionParts,
      protectedObjects,
      writeRoots,
      diagnostics: this.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.severity, diagnostic.path]),
    })).digest("hex");
    return {
      workspace: this.workspace,
      repositories: this.repositories,
      writeRoots,
      protectedObjects,
      protectedAncestors,
      protectedIdentities: [...this.identities].sort(),
      diagnostics: this.diagnostics,
      ok,
      version,
      caseInsensitive: this.caseInsensitive,
    };
  }

  private async collect(): Promise<void> {
    this.versionParts.push(["workspace", await this.identityOf(this.workspace)]);
    for (const name of AGENT_METADATA_DIRECTORIES) {
      await this.protect(join(this.workspace, name), "tree", "agent-metadata");
    }

    const discovered = await discoverGitRepository(this.workspace, { env: this.environment.env });
    this.diagnostics.push(...discovered.diagnostics);
    const layouts: GitRepositoryLayout[] = [];
    if (discovered.layout) layouts.push(discovered.layout);
    // The workspace root's own `.git` entry is always control metadata. An
    // absent one must not be created, and an invalid one must not be completed
    // into a live Git directory with planted hooks or configuration.
    if (!discovered.layout || discovered.layout.worktree !== this.workspace) {
      const ownDotGit = join(this.workspace, ".git");
      const ownEntry = await statIfExists(ownDotGit) ?? await lstatIfExists(ownDotGit);
      if (!ownEntry) await this.protect(ownDotGit, "tree", "git-control");
      else if (ownEntry.isDirectory()) await this.protect(ownDotGit, "tree", "git-control");
      else {
        await this.protectPointer(ownDotGit);
        await this.protectPointerTarget(ownDotGit);
      }
    }

    await this.addSubmodules(layouts);
    if (layouts.length > this.limits.maxRepositories) {
      this.fatal("scale-limit", this.workspace, `Workspace contains more than ${this.limits.maxRepositories} Git repositories.`);
      return;
    }
    for (const layout of layouts) await this.addRepository(layout);
  }

  /** Breadth-first: `.gitmodules` paths whose `.git` resolves to a gitdir. */
  private async addSubmodules(layouts: GitRepositoryLayout[]): Promise<void> {
    const seen = new Set(layouts.map((layout) => layout.gitDir));
    for (let index = 0; index < layouts.length; index += 1) {
      if (layouts.length > this.limits.maxRepositories) return;
      const parent = layouts[index]!;
      if (!parent.worktree) continue;
      const gitmodules = join(parent.worktree, ".gitmodules");
      const text = await readSmallTextFile(gitmodules, MAX_GITMODULES_BYTES).catch((error) => {
        if (error instanceof GitInspectionError) {
          this.warning("inspection-failed", gitmodules, error.message);
          return undefined;
        }
        throw error;
      });
      if (text === undefined) continue;
      for (const entry of parseGitConfig(text).entries) {
        if (entry.section !== "submodule" || entry.name !== "path" || !entry.value) continue;
        const path = resolve(parent.worktree, entry.value);
        if (!isSameOrInside(parent.worktree, path) || path === parent.worktree) continue;
        const layout = await layoutForWorktree(path, this.diagnostics);
        if (!layout || seen.has(layout.gitDir)) continue;
        seen.add(layout.gitDir);
        layouts.push(layout);
      }
    }
  }

  private async addRepository(layout: GitRepositoryLayout): Promise<void> {
    const { gitDir, commonDir } = layout;
    this.versionParts.push(["layout", layout.kind, layout.worktree, gitDir, commonDir, layout.verified]);
    const linked = await this.linkedWorktrees(commonDir);
    const worktreeRoots = [...new Set([...(layout.worktree ? [layout.worktree] : []), ...linked])];

    const branch = await currentBranch(gitDir);
    const config = await loadGitConfig({
      gitDir,
      ...(layout.dotGit && layout.dotGitType === "directory" ? { logicalGitDir: layout.dotGit } : {}),
      commonDir,
      ...(branch ? { currentBranch: branch } : {}),
    }, this.environment);
    this.diagnostics.push(...config.diagnostics);
    for (const file of config.files) {
      this.versionParts.push(["config", file.path, file.exists, file.contentHash, file.active]);
      if (file.scope === "system" && !file.exists && !file.includedFrom) continue;
      await this.protect(file.path, "file", "git-control");
      await this.protect(`${file.path}.lock`, "file", "git-control");
    }
    // Per-worktree config files are protected whether or not the extension is on.
    for (const path of new Set([join(commonDir, "config.worktree"), join(gitDir, "config.worktree")])) {
      await this.protect(path, "file", "git-control");
      await this.protect(`${path}.lock`, "file", "git-control");
    }
    await this.protect(join(commonDir, "config"), "file", "git-control");
    await this.protect(join(commonDir, "config.lock"), "file", "git-control");

    // Pointers: `.git` file, commondir, the linked worktree's back-pointer.
    if (layout.dotGit && layout.dotGitType === "file") {
      await this.protectPointer(layout.dotGit);
    }
    await this.protectPointer(join(gitDir, "commondir"));
    if (layout.kind === "linked-worktree") await this.protectPointer(join(gitDir, "gitdir"));
    // Other worktrees of this repository keep their `.git` pointer files protected too.
    for (const root of linked) {
      if (root !== layout.worktree) await this.protectPointer(join(root, ".git"));
    }
    await this.protectWorktreePointers(commonDir);
    await this.protectModules([gitDir, commonDir]);

    const hooks = await resolveHooks({ layout, config, homeDir: this.environment.homeDir, worktreeRoots }, this.diagnostics);
    for (const directory of hooks.protectedDirs) {
      await this.protect(directory, "tree", "git-hooks");
      this.versionParts.push(["hooks", directory, await this.identityOf(directory), await this.identityOf(dirname(directory))]);
    }
    for (const entry of hooks.entryPoints) {
      const info = await lstatIfExists(entry);
      await this.protect(entry, info?.isDirectory() ? "tree" : "file", "git-hooks");
    }

    if (layout.verified) {
      this.addWriteRoot(gitDir);
      this.addWriteRoot(commonDir);
    }

    this.repositories.push({
      ...layout,
      config: { files: config.files, entries: config.entries.filter((entry) => !entry.conditional) },
      hooks,
      workingData: [
        ...GIT_WORKING_DATA.perWorktree.map((name) => join(gitDir, name)),
        ...GIT_WORKING_DATA.common.map((name) => join(commonDir, name)),
      ],
    });
  }

  /** Worktree roots registered in `<common>/worktrees/*` whose back-pointers name a `.git` file. */
  private async linkedWorktrees(commonDir: string): Promise<string[]> {
    const directory = join(commonDir, "worktrees");
    const roots: string[] = [];
    for (const id of await this.listDirectory(directory, this.limits.maxLinkedWorktrees)) {
      const backPointer = await readSmallTextFile(join(directory, id, "gitdir"), MAX_POINTER_BYTES).catch((error) => {
        if (error instanceof GitInspectionError) return undefined;
        throw error;
      });
      const value = backPointer?.trim();
      if (!value) continue;
      const dotGit = isAbsolute(value) ? value : resolve(directory, id, value);
      if (basename(dotGit) !== ".git") continue;
      roots.push((await realpathIfExists(dirname(dotGit))) ?? dirname(dotGit));
    }
    return roots;
  }

  private async protectWorktreePointers(commonDir: string): Promise<void> {
    const directory = join(commonDir, "worktrees");
    if (!await lstatIfExists(directory)) {
      // No linked worktrees: creating one changes where Git directories point.
      await this.protect(directory, "tree", "git-pointer");
      return;
    }
    for (const id of await this.listDirectory(directory, this.limits.maxLinkedWorktrees)) {
      const base = join(directory, id);
      for (const name of ["gitdir", "commondir"]) await this.protectPointer(join(base, name));
      await this.protect(join(base, "config.worktree"), "file", "git-control");
      await this.protect(join(base, "config.worktree.lock"), "file", "git-control");
    }
  }

  /** Submodule gitdirs under `modules/`: their config, hooks and pointers stay protected. */
  private async protectModules(gitDirs: readonly string[]): Promise<void> {
    let budget = this.limits.maxModuleDirectories;
    const visit = async (directory: string, depth: number): Promise<void> => {
      if (depth > 16) {
        this.fatal("scale-limit", directory, `Submodule Git directories nest deeper than 16 levels under ${directory}.`);
        return;
      }
      for (const name of await this.listDirectory(directory, this.limits.maxModuleDirectories)) {
        budget -= 1;
        if (budget < 0) {
          this.fatal("scale-limit", directory, `More than ${this.limits.maxModuleDirectories} submodule directories.`);
          return;
        }
        const child = join(directory, name);
        const info = await lstatIfExists(child);
        if (!info?.isDirectory()) continue;
        if (await isGitDirectory(child)) {
          for (const file of ["config", "config.worktree"]) {
            await this.protect(join(child, file), "file", "git-control");
            await this.protect(join(child, `${file}.lock`), "file", "git-control");
          }
          await this.protect(join(child, "hooks"), "tree", "git-hooks");
          await this.protectPointer(join(child, "commondir"));
          await visit(join(child, "modules"), depth + 1);
        } else {
          // Submodule names may contain `/`: keep descending until a gitdir.
          await visit(child, depth + 1);
        }
      }
    };
    for (const gitDir of new Set(gitDirs)) {
      const modules = join(gitDir, "modules");
      if (!await lstatIfExists(modules)) {
        await this.protect(modules, "tree", "git-pointer");
        continue;
      }
      await visit(modules, 0);
    }
  }

  /** Control objects of whatever a `.git` file names, even when Git would reject it today. */
  private async protectPointerTarget(dotGit: string): Promise<void> {
    const text = await readSmallTextFile(dotGit, MAX_POINTER_BYTES).catch((error) => {
      if (error instanceof GitInspectionError) return undefined;
      throw error;
    });
    const match = text === undefined ? undefined : /^gitdir: (.+?)[ \t\r\n]*$/s.exec(text);
    if (!match?.[1] || match[1].includes("\n")) return;
    const target = resolve(dirname(dotGit), match[1]);
    for (const name of ["config", "config.lock", "config.worktree", "config.worktree.lock"]) {
      await this.protect(join(target, name), "file", "git-control");
    }
    await this.protect(join(target, "hooks"), "tree", "git-hooks");
    await this.protectPointer(join(target, "commondir"));
    await this.protectPointer(join(target, "gitdir"));
  }

  private async protectPointer(path: string): Promise<void> {
    await this.protect(path, "file", "git-pointer");
    await this.protect(`${path}.lock`, "file", "git-pointer");
    const text = await readSmallTextFile(path, MAX_POINTER_BYTES).catch((error) => {
      if (error instanceof GitInspectionError) return `unreadable:${error.code}`;
      throw error;
    });
    this.versionParts.push(["pointer", path, text === undefined ? null : createHash("sha256").update(text).digest("hex")]);
  }

  /**
   * Record a protected object at both its logical and canonical location. An
   * existing tree is walked (bounded) so symlinks inside it protect their
   * targets and hard-link aliases can be recognized by identity.
   */
  private async protect(path: string, kind: "file" | "tree", reason: SandboxProtectedObject["reason"]): Promise<void> {
    const logical = resolve(path);
    const info = await lstatIfExists(logical);
    let canonical: string;
    try {
      canonical = await canonicalPathAllowMissing(logical);
    } catch (error) {
      if (!(error instanceof GitInspectionError) || error.code !== "ENOENT") throw error;
      // A dangling symlink: protect the would-be target so it cannot be created.
      canonical = await this.danglingTarget(logical);
    }
    const target = await lstatIfExists(canonical);
    const effectiveKind = target?.isDirectory() ? "tree" : kind;
    for (const candidate of new Set([logical, canonical])) {
      const existing = this.protectedObjects.get(candidate);
      const absent = candidate === logical ? !info : !target;
      const object: SandboxProtectedObject = {
        path: candidate,
        kind: existing?.kind === "tree" ? "tree" : effectiveKind,
        reason: existing?.reason ?? reason,
        ...(absent ? { absent: true } : {}),
      };
      this.protectedObjects.set(candidate, object);
    }
    if (target?.isFile()) this.identities.add(identityKey(target));
    if (target?.isDirectory()) await this.walkProtectedTree(canonical, reason);
  }

  private async danglingTarget(path: string): Promise<string> {
    let current = path;
    for (let hops = 0; hops < 40; hops += 1) {
      const info = await lstatIfExists(current);
      if (!info?.isSymbolicLink()) return canonicalPathAllowMissing(current);
      const link = await readlink(current).catch((error) => { throw inspectionError(current, error); });
      current = resolve(dirname(current), link);
    }
    throw new GitInspectionError(path, "ELOOP", `Too many symbolic links resolving ${path}`);
  }

  private async walkProtectedTree(root: string, reason: SandboxProtectedObject["reason"]): Promise<void> {
    // Direct writes replace files with a new inode, so a hard-link alias never
    // reaches agent metadata; only Git control trees (small) record identities.
    const recordIdentities = reason !== "agent-metadata";
    const pending = [root];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const directory = pending.pop()!;
      if (visited.has(directory)) continue;
      visited.add(directory);
      let handle;
      try {
        handle = await opendir(directory);
      } catch (error) {
        throw inspectionError(directory, error);
      }
      try {
        for await (const entry of handle) {
          this.treeEntries += 1;
          if (this.treeEntries > this.limits.maxProtectedTreeEntries) {
            throw new GitInspectionError(directory, "E2BIG", `traversal exceeds ${this.limits.maxProtectedTreeEntries} entries`);
          }
          const path = join(directory, entry.name);
          if (entry.isSymbolicLink()) {
            this.symlinkTargets += 1;
            if (this.symlinkTargets > this.limits.maxProtectedSymlinkTargets) {
              throw new GitInspectionError(directory, "E2BIG", `traversal exceeds ${this.limits.maxProtectedSymlinkTargets} symlink targets`);
            }
            const target = await realpathIfExists(path);
            if (target === undefined) {
              const dangling = await this.danglingTarget(path);
              this.addProtected(dangling, "file", reason, true);
              continue;
            }
            const targetInfo = await statIfExists(target);
            this.addProtected(target, targetInfo?.isDirectory() ? "tree" : "file", reason, false);
            if (targetInfo?.isFile()) this.identities.add(identityKey(targetInfo));
            if (targetInfo?.isDirectory()) pending.push(target);
            continue;
          }
          if (entry.isDirectory()) pending.push(path);
          else if (recordIdentities && entry.isFile()) {
            const info = await lstatIfExists(path);
            if (info?.isFile()) this.identities.add(identityKey(info));
          } else if (!entry.isFile() && !entry.isDirectory()) {
            // Unknown d_type (some filesystems): classify with lstat.
            const info = await lstatIfExists(path);
            if (info?.isDirectory()) pending.push(path);
            else if (info?.isSymbolicLink()) pending.push(...await this.symlinkFallback(path, reason));
          }
        }
      } catch (error) {
        throw inspectionError(directory, error);
      }
    }
  }

  private async symlinkFallback(path: string, reason: SandboxProtectedObject["reason"]): Promise<string[]> {
    const target = await realpathIfExists(path);
    if (target === undefined) {
      this.addProtected(await this.danglingTarget(path), "file", reason, true);
      return [];
    }
    const info = await statIfExists(target);
    this.addProtected(target, info?.isDirectory() ? "tree" : "file", reason, false);
    return info?.isDirectory() ? [target] : [];
  }

  private addProtected(path: string, kind: "file" | "tree", reason: SandboxProtectedObject["reason"], absent: boolean): void {
    const existing = this.protectedObjects.get(path);
    this.protectedObjects.set(path, {
      path,
      kind: existing?.kind === "tree" ? "tree" : kind,
      reason: existing?.reason ?? reason,
      ...(absent && (existing?.absent ?? true) ? { absent: true } : {}),
    });
  }

  private addWriteRoot(path: string): void {
    this.writeRoots.set(path, { path, kind: "tree" });
  }

  private async listDirectory(directory: string, limit: number): Promise<string[]> {
    const info = await lstatIfExists(directory);
    if (!info?.isDirectory()) return [];
    const names: string[] = [];
    let handle;
    try {
      handle = await opendir(directory);
    } catch (error) {
      throw inspectionError(directory, error);
    }
    try {
      for await (const entry of handle) {
        names.push(entry.name);
        if (names.length > limit) {
          this.fatal("scale-limit", directory, `${directory} has more than ${limit} entries.`);
          break;
        }
      }
    } catch (error) {
      throw inspectionError(directory, error);
    }
    return names.sort();
  }

  /**
   * Directories whose rename/unlink/replace must be refused: every ancestor of a
   * protected object or nested write root that is itself writable (inside the
   * workspace or a Git write root). Renaming `.git` and recreating it would
   * otherwise escape every protection below it.
   */
  private ancestorsOf(objects: readonly SandboxProtectedObject[], roots: readonly SandboxWriteTarget[]): string[] {
    const writable = [this.workspace, ...roots.map((root) => root.path)];
    const ancestors = new Set<string>();
    const consider = (path: string, includeSelf: boolean) => {
      let current = includeSelf ? path : dirname(path);
      while (true) {
        if (writable.some((root) => isSameOrInside(root, current, this.caseInsensitive))) ancestors.add(current);
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
    };
    for (const object of objects) consider(object.path, false);
    for (const root of roots) {
      if (writable.some((other) => other !== root.path && isSameOrInside(other, root.path, this.caseInsensitive))) consider(root.path, true);
    }
    return [...ancestors].sort();
  }

  private async identityOf(path: string): Promise<string | null> {
    const info = await statIfExists(path).catch((error) => {
      if (error instanceof GitInspectionError) return undefined;
      throw error;
    });
    return info ? identityKey(info) : null;
  }

  private fatal(code: GitTopologyDiagnostic["code"], path: string, message: string): void {
    this.diagnostics.push({ code, severity: "fatal", path, message });
  }

  private warning(code: GitTopologyDiagnostic["code"], path: string, message: string): void {
    this.diagnostics.push({ code, severity: "warning", path, message });
  }
}

/** Effective value of a key (last wins) for one repository. */
export function gitConfigValue(repository: Pick<GitRepositoryTopology, "config">, key: string): string | null | undefined {
  const normalized = normalizeKey(key);
  for (let index = repository.config.entries.length - 1; index >= 0; index -= 1) {
    const entry = repository.config.entries[index]!;
    if (entry.key === normalized) return entry.value;
  }
  return undefined;
}

function normalizeKey(key: string): string {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first < 0) return key.toLowerCase();
  if (first === last) return key.toLowerCase();
  return `${key.slice(0, first).toLowerCase()}.${key.slice(first + 1, last)}.${key.slice(last + 1).toLowerCase()}`;
}

export type { LoadedGitConfig };
export { gitConfigKey };
