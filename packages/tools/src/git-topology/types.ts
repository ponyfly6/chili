import type { SandboxProtectedObject, SandboxWriteTarget } from "../sandbox/contract.js";

export type GitDiagnosticSeverity = "fatal" | "warning";

export type GitDiagnosticCode =
  /** A `.git` pointer, `commondir` or submodule link that lacks a matching back-pointer. */
  | "unverified-pointer"
  /** A pointer names a directory that is not a Git directory. */
  | "invalid-gitdir"
  | "pointer-loop"
  | "include-depth"
  | "include-unsupported"
  | "config-syntax"
  | "conditional-include"
  | "inspection-failed"
  | "scale-limit"
  | "unsupported-layout";

export interface GitTopologyDiagnostic {
  code: GitDiagnosticCode;
  /** `fatal` means the write boundary could not be proven; callers must refuse writes. */
  severity: GitDiagnosticSeverity;
  path?: string;
  message: string;
}

export type GitRepositoryKind = "main" | "linked-worktree" | "submodule" | "bare";

export interface GitRepositoryLayout {
  kind: GitRepositoryKind;
  /** Canonical working-tree root; absent for bare repositories. */
  worktree?: string;
  /** `<worktree>/.git`, the logical pointer entry. */
  dotGit?: string;
  dotGitType?: "directory" | "file";
  /** Canonical per-worktree Git directory (`$GIT_DIR`). */
  gitDir: string;
  /** Canonical shared Git directory (`$GIT_COMMON_DIR`). */
  commonDir: string;
  /**
   * True only when every pointer was confirmed from both sides: the worktree
   * back-pointer and `worktrees/` parent, or the submodule `core.worktree`
   * back-pointer and the superproject's `modules/` parent.
   */
  verified: boolean;
  /** Superproject worktree of a submodule. */
  superproject?: string;
  /** The repository was found by walking up from the workspace, not inside it. */
  enclosesWorkspace?: boolean;
}

export type GitConfigScope = "system" | "global" | "local" | "worktree";

export interface GitConfigFileRecord {
  /** Absolute path as Git resolves it (before following symlinks). */
  path: string;
  /** Canonical path when the file exists. */
  canonicalPath?: string;
  scope: GitConfigScope;
  exists: boolean;
  includedFrom?: string;
  /** `include.path` (unconditional) or the `includeIf` condition text. */
  condition?: string;
  /**
   * Whether this file's entries are effective now. `unknown` conditional
   * includes (`hasconfig:`) and inactive `onbranch:` includes are still
   * protected, because a sandboxed branch switch could activate them.
   */
  active: boolean | "unknown";
  contentHash?: string;
  parseError?: string;
}

export interface EffectiveGitConfigEntry {
  key: string;
  value: string | null;
  scope: GitConfigScope;
  /** File the entry was read from. */
  origin: string;
  line: number;
  /** True when the entry came from an include that is not known to be active. */
  conditional?: boolean;
}

export interface GitHooksResolution {
  /** Hooks directory Git uses now for this worktree. */
  effectiveDir: string;
  /** The `core.hooksPath` entry that produced `effectiveDir`, if any. */
  hooksPath?: EffectiveGitConfigEntry;
  /** Every directory protected as a hooks location (default, all hooksPath candidates, forwarders). */
  protectedDirs: string[];
  /** Files reached through recognized forwarders (husky, pre-commit, lefthook, hook symlinks). */
  entryPoints: string[];
}

export interface GitRepositoryTopology extends GitRepositoryLayout {
  config: {
    files: GitConfigFileRecord[];
    /** Effective entries in Git's order; the last value for a key wins. */
    entries: EffectiveGitConfigEntry[];
  };
  hooks: GitHooksResolution;
  /** Writable Git working data for display (index and its lock, objects, refs, reflog, HEAD, stash, ...). */
  workingData: string[];
}

export interface GitTopology {
  /** Canonical workspace root the topology was computed from. */
  workspace: string;
  repositories: GitRepositoryTopology[];
  /** Verified Git directories outside or inside the workspace that sandboxed Git may write. */
  writeRoots: SandboxWriteTarget[];
  protectedObjects: SandboxProtectedObject[];
  protectedAncestors: string[];
  /** Device/inode identities of existing protected files, used to detect hard-link aliases. */
  protectedIdentities: GitObjectIdentityKey[];
  diagnostics: GitTopologyDiagnostic[];
  /** False when a fatal diagnostic exists; writes must then be refused. */
  ok: boolean;
  /** Changes when configuration, pointers, hooks paths or their parents' identities change. */
  version: string;
  caseInsensitive: boolean;
}

/** `${dev}:${ino}` of an existing object. */
export type GitObjectIdentityKey = string;
