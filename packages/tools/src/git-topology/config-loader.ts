import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { gitConfigKey, parseGitBoolean, parseGitConfig } from "./config-parser.js";
import { GitInspectionError, readSmallTextFile, realpathIfExists, statIfExists } from "./fs-utils.js";
import type {
  EffectiveGitConfigEntry,
  GitConfigFileRecord,
  GitConfigScope,
  GitTopologyDiagnostic,
} from "./types.js";
import { wildmatch } from "./wildmatch.js";

/** git/config.c MAX_INCLUDE_DEPTH: deeper nesting (including any cycle) makes Git die. */
export const GIT_MAX_INCLUDE_DEPTH = 10;
const MAX_CONFIG_FILE_BYTES = 1024 * 1024;
const MAX_CONFIG_FILES = 128;

export interface GitConfigEnvironment {
  /** Host-verified home directory; never the HOME of a tool call. */
  homeDir: string;
  /** Host environment used for GIT_CONFIG_* and XDG_CONFIG_HOME. */
  env: Readonly<Record<string, string | undefined>>;
  /** Overrides system config discovery (ordered as Git reads them). */
  systemConfigPaths?: readonly string[];
}

export interface GitConfigRepositoryContext {
  /** Canonical per-worktree Git directory. */
  gitDir: string;
  /** Absolute, non-canonical Git directory; `gitdir:` conditions also try it. */
  logicalGitDir?: string;
  commonDir: string;
  /** Short branch name of this worktree's HEAD, for `onbranch:`. */
  currentBranch?: string;
}

export interface LoadedGitConfig {
  files: GitConfigFileRecord[];
  /** All entries in Git's order; `conditional` entries come from includes not known to be active. */
  entries: EffectiveGitConfigEntry[];
  diagnostics: GitTopologyDiagnostic[];
}

/**
 * Read the configuration Git would see for one worktree, in Git's order:
 * system, global (XDG then ~/.gitconfig), local, then `config.worktree` when
 * `extensions.worktreeConfig` is enabled, following `include` and `includeIf`.
 * Files are parsed directly; Git is never executed.
 */
export async function loadGitConfig(
  repository: GitConfigRepositoryContext,
  environment: GitConfigEnvironment,
): Promise<LoadedGitConfig> {
  const loader = new ConfigLoader(repository, environment);
  for (const path of await systemConfigPaths(environment)) await loader.readRoot(path, "system");
  for (const path of globalConfigPaths(environment)) await loader.readRoot(path, "global");
  await loader.readRoot(join(repository.commonDir, "config"), "local");
  const worktreeConfig = lastEffective(loader.entries.filter((entry) => entry.scope === "local"), "extensions.worktreeconfig");
  if (worktreeConfig && parseGitBoolean(worktreeConfig.value) === true) {
    await loader.readRoot(join(repository.gitDir, "config.worktree"), "worktree");
  }
  return { files: loader.files, entries: loader.entries, diagnostics: loader.diagnostics };
}

export function lastEffective(entries: readonly EffectiveGitConfigEntry[], key: string): EffectiveGitConfigEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.key === key && !entry.conditional) return entry;
  }
  return undefined;
}

class ConfigLoader {
  readonly files: GitConfigFileRecord[] = [];
  readonly entries: EffectiveGitConfigEntry[] = [];
  readonly diagnostics: GitTopologyDiagnostic[] = [];
  private stopped = false;

  constructor(
    private readonly repository: GitConfigRepositoryContext,
    private readonly environment: GitConfigEnvironment,
  ) {}

  async readRoot(path: string, scope: GitConfigScope): Promise<void> {
    await this.readFile(resolve(path), scope, { active: true }, [], 0);
  }

  private async readFile(
    path: string,
    scope: GitConfigScope,
    meta: { includedFrom?: string; condition?: string; active: boolean | "unknown" },
    stack: readonly string[],
    depth: number,
  ): Promise<void> {
    if (this.stopped) return;
    const record: GitConfigFileRecord = {
      path,
      scope,
      exists: false,
      active: meta.active,
      ...(meta.includedFrom ? { includedFrom: meta.includedFrom } : {}),
      ...(meta.condition ? { condition: meta.condition } : {}),
    };
    this.files.push(record);
    if (this.files.length > MAX_CONFIG_FILES) {
      this.fatal("scale-limit", path, `Git configuration includes more than ${MAX_CONFIG_FILES} files.`);
      return;
    }
    let text: string | undefined;
    try {
      text = await readSmallTextFile(path, MAX_CONFIG_FILE_BYTES);
    } catch (error) {
      this.fatal("inspection-failed", path, error instanceof Error ? error.message : String(error));
      return;
    }
    if (text === undefined) return;
    record.exists = true;
    record.contentHash = createHash("sha256").update(text, "utf8").digest("hex");
    try {
      const canonical = await realpathIfExists(path);
      if (canonical) record.canonicalPath = canonical;
    } catch (error) {
      this.fatal("inspection-failed", path, error instanceof Error ? error.message : String(error));
      return;
    }
    const identity = record.canonicalPath ?? path;
    if (stack.includes(identity)) {
      this.fatal("include-depth", path, `Git configuration include cycle through ${path}; Git refuses this configuration.`);
      return;
    }
    const nextStack = [...stack, identity];

    const parsed = parseGitConfig(text);
    if (parsed.error) {
      record.parseError = parsed.error.message;
      this.diagnostics.push({
        code: "config-syntax", severity: "warning", path,
        message: `${path}: ${parsed.error.message}. Git rejects this file; hooks paths it may name are still protected.`,
      });
      // Over-approximate: a hooks path in an unparsable file is still protected.
      for (const match of text.matchAll(/^[ \t]*hookspath[ \t]*=[ \t]*(.*?)[ \t]*$/gim)) {
        const value = match[1]!.replace(/^"(.*)"$/, "$1");
        this.entries.push({ key: "core.hookspath", value, scope, origin: path, line: 0, conditional: true });
      }
    }
    for (const entry of parsed.entries) {
      const key = gitConfigKey(entry);
      this.entries.push({
        key, value: entry.value, scope, origin: path, line: entry.line,
        ...(meta.active === true ? {} : { conditional: true }),
      });
      if (entry.name !== "path") continue;
      if (entry.section === "include" && entry.subsection === undefined) {
        await this.include(entry.value, path, scope, meta.active, "include.path", nextStack, depth);
      } else if (entry.section === "includeif" && entry.subsection !== undefined) {
        const condition = await this.evaluateCondition(entry.subsection, path);
        await this.include(entry.value, path, scope, combine(meta.active, condition), `includeIf.${entry.subsection}`, nextStack, depth);
      }
      if (this.stopped) return;
    }
  }

  private async include(
    value: string | null,
    from: string,
    scope: GitConfigScope,
    active: boolean | "unknown",
    condition: string,
    stack: readonly string[],
    depth: number,
  ): Promise<void> {
    if (value === null || value.length === 0) return;
    const target = this.resolveIncludePath(value, from);
    if (!target) return;
    if (depth + 1 > GIT_MAX_INCLUDE_DEPTH) {
      this.fatal("include-depth", target, `Git configuration includes nest deeper than ${GIT_MAX_INCLUDE_DEPTH} levels; Git refuses this configuration.`);
      return;
    }
    await this.readFile(target, scope, { includedFrom: from, condition, active }, stack, depth + 1);
  }

  private resolveIncludePath(value: string, from: string): string | undefined {
    const expanded = this.expandHome(value, from);
    if (expanded === undefined) return undefined;
    // Relative includes are relative to the including file's own path, as written.
    return isAbsolute(expanded) ? resolve(expanded) : resolve(dirname(from), expanded);
  }

  private expandHome(value: string, origin: string): string | undefined {
    if (value === "~") return this.environment.homeDir;
    if (value.startsWith("~/")) return join(this.environment.homeDir, value.slice(2));
    if (value.startsWith("~") || value.startsWith("%(prefix)/")) {
      this.diagnostics.push({
        code: "include-unsupported", severity: "warning", path: origin,
        message: `${origin}: cannot resolve ${JSON.stringify(value)} without running Git; it is not followed.`,
      });
      return undefined;
    }
    return value;
  }

  private async evaluateCondition(condition: string, from: string): Promise<boolean | "unknown"> {
    if (condition.startsWith("gitdir:")) return this.matchGitDir(condition.slice("gitdir:".length), from, false);
    if (condition.startsWith("gitdir/i:")) return this.matchGitDir(condition.slice("gitdir/i:".length), from, true);
    if (condition.startsWith("onbranch:")) {
      const branch = this.repository.currentBranch;
      if (!branch) return false;
      let pattern = condition.slice("onbranch:".length);
      if (pattern.endsWith("/")) pattern += "**";
      return wildmatch(pattern, branch);
    }
    if (condition.startsWith("hasconfig:")) {
      this.diagnostics.push({
        code: "conditional-include", severity: "warning", path: from,
        message: `${from}: includeIf "${condition}" is not evaluated; its file is protected but its values are not treated as effective.`,
      });
      return "unknown";
    }
    // Git ignores unknown conditions.
    return false;
  }

  private async matchGitDir(raw: string, from: string, caseInsensitive: boolean): Promise<boolean> {
    let pattern = this.expandHome(raw, from);
    if (pattern === undefined) return false;
    let prefix = 0;
    if (pattern.startsWith("./") || pattern.startsWith(".\\")) {
      const origin = (await realpathIfExists(from)) ?? from;
      const directory = dirname(origin);
      pattern = `${directory}${pattern.slice(1)}`;
      prefix = directory.length + 1;
    } else if (!isAbsolute(pattern)) {
      pattern = `**/${pattern}`;
    }
    if (pattern.endsWith("/")) pattern += "**";
    const texts = [this.repository.gitDir, ...(this.repository.logicalGitDir ? [this.repository.logicalGitDir] : [])];
    for (const text of texts) {
      if (prefix > 0) {
        if (text.length < prefix) continue;
        const left = pattern.slice(0, prefix);
        const right = text.slice(0, prefix);
        if (caseInsensitive ? left.toLowerCase() !== right.toLowerCase() : left !== right) continue;
      }
      if (wildmatch(pattern.slice(prefix), text.slice(prefix), { caseInsensitive })) return true;
    }
    return false;
  }

  private fatal(code: GitTopologyDiagnostic["code"], path: string, message: string): void {
    this.diagnostics.push({ code, severity: "fatal", path, message });
    if (code === "scale-limit") this.stopped = true;
  }
}

function combine(parent: boolean | "unknown", condition: boolean | "unknown"): boolean | "unknown" {
  if (parent === false || condition === false) return false;
  if (parent === "unknown" || condition === "unknown") return "unknown";
  return true;
}

function envFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  return parseGitBoolean(value) ?? false;
}

function globalConfigPaths(environment: GitConfigEnvironment): string[] {
  const explicit = environment.env.GIT_CONFIG_GLOBAL;
  if (explicit !== undefined) return explicit ? [explicit] : [];
  const xdg = environment.env.XDG_CONFIG_HOME;
  return [
    xdg ? join(xdg, "git", "config") : join(environment.homeDir, ".config", "git", "config"),
    join(environment.homeDir, ".gitconfig"),
  ];
}

async function systemConfigPaths(environment: GitConfigEnvironment): Promise<string[]> {
  if (envFlag(environment.env.GIT_CONFIG_NOSYSTEM)) return [];
  const explicit = environment.env.GIT_CONFIG_SYSTEM;
  if (explicit !== undefined) return explicit ? [explicit] : [];
  if (environment.systemConfigPaths) return [...environment.systemConfigPaths];
  return defaultSystemConfigCandidates(environment.env);
}

/**
 * Git's system file is a build-time location. Without executing Git, every
 * known install location is read, in a stable order. This over-approximates
 * protection (all candidates' hooks paths and includes are protected).
 */
export async function defaultSystemConfigCandidates(env: Readonly<Record<string, string | undefined>>): Promise<string[]> {
  const candidates = new Set<string>();
  if (process.platform === "win32") {
    for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"], "C:\\Program Files"]) {
      if (root) {
        candidates.add(join(root, "Git", "etc", "gitconfig"));
        candidates.add(join(root, "Git", "mingw64", "etc", "gitconfig"));
      }
    }
    if (env.ProgramData) candidates.add(join(env.ProgramData, "Git", "config"));
  } else {
    for (const path of [
      "/etc/gitconfig",
      "/usr/local/etc/gitconfig",
      "/opt/homebrew/etc/gitconfig",
      "/opt/local/etc/gitconfig",
      "/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig",
      "/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig",
    ]) candidates.add(path);
  }
  // `<prefix>/etc/gitconfig` of the Git found on PATH, located without running it.
  for (const directory of (env.PATH ?? env.Path ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!directory || !isAbsolute(directory)) continue;
    const executable = join(directory, process.platform === "win32" ? "git.exe" : "git");
    try {
      const info = await statIfExists(executable);
      if (!info?.isFile()) continue;
      const real = await realpathIfExists(executable);
      if (real) candidates.add(join(dirname(dirname(real)), "etc", "gitconfig"));
    } catch (error) {
      if (!(error instanceof GitInspectionError)) throw error;
    }
  }
  return [...candidates];
}
