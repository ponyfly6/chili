import { execFile } from "node:child_process";
import { realpath as fsRealpath, stat } from "node:fs/promises";
import { win32 } from "node:path";

/**
 * Locates the Git for Windows Bash that Chili runs on win32 (design §8.4 前置工作, §11 W1).
 *
 * Never trusts a PATH lookup of the bare word `bash`: `C:\Windows\System32\bash.exe` is the
 * WSL launcher, whose commands run inside a VM that ignores Windows tokens and firewall rules,
 * and a `bash.exe` planted inside the workspace must never become the shell. Every path here is
 * handled with `path.win32`, so the logic is unit-testable on any host through `WindowsShellHost`.
 */

export type GitBashSource = "explicit" | "registry" | "program-files" | "path-git" | "path-bash";

export type GitBashRejection =
  | "not_found"
  | "relative_path"
  | "wsl_launcher"
  | "inside_workspace"
  | "untrusted_location"
  | "not_git_for_windows";

export interface GitBashAttempt {
  path: string;
  source: GitBashSource;
  rejected: GitBashRejection;
  detail?: string;
}

export type GitBashLocation =
  | { ok: true; path: string; installRoot: string; source: GitBashSource; attempts: readonly GitBashAttempt[] }
  | { ok: false; reason: "git_bash_not_found"; message: string; attempts: readonly GitBashAttempt[] };

/** Host effects used by the locator; the default implementation touches the real Windows host. */
export interface WindowsShellHost {
  env: Readonly<Record<string, string | undefined>>;
  /** True only for an existing regular file. */
  fileExists(path: string): Promise<boolean>;
  /** Resolves symlinks and junctions; rejects when the path does not exist. */
  realpath(path: string): Promise<string>;
  /** Reads a registry string value, or `undefined` when the key or value is absent. */
  queryRegistry(key: string, value: string): Promise<string | undefined>;
}

export interface LocateGitBashOptions {
  /** Workspace and other write roots; a shell inside any of them is rejected. */
  workspaceRoots: readonly string[];
  /** A user-configured `bash.exe`; validated exactly like discovered candidates. */
  explicitPath?: string;
  host?: WindowsShellHost;
}

export type WslLauncherKind = "wsl-binary" | "system-bash" | "windows-apps" | "wsl-install";

export interface WslLauncherClassification {
  kind: WslLauncherKind;
  detail: string;
}

const GIT_FOR_WINDOWS_REGISTRY_KEYS = [
  "HKLM\\SOFTWARE\\GitForWindows",
  "HKCU\\SOFTWARE\\GitForWindows",
  "HKLM\\SOFTWARE\\WOW6432Node\\GitForWindows",
] as const;

const WSL_BINARY_NAMES = new Set([
  "wsl", "wsl.exe",
  "wslhost", "wslhost.exe",
  "wslg", "wslg.exe",
  "wslservice", "wslservice.exe",
  "wslrelay", "wslrelay.exe",
  "wslconfig", "wslconfig.exe",
]);

const SYSTEM_BASH_NAMES = new Set(["bash", "bash.exe"]);

const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;

/** Reads an environment value the way Windows does: names are case-insensitive. */
export function windowsEnvValue(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === wanted && value !== undefined) return value;
  }
  return undefined;
}

export function windowsSystemRoot(env: Readonly<Record<string, string | undefined>>): string {
  const value = windowsEnvValue(env, "SystemRoot") ?? windowsEnvValue(env, "windir");
  return value && DRIVE_ABSOLUTE.test(value) ? win32.normalize(value) : "C:\\Windows";
}

/** Normalized, case-folded comparison key; strips the `\\?\` prefix of local drive paths. */
function comparisonKey(path: string): string {
  let value = path;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(value)) value = value.slice(4);
  value = win32.normalize(value);
  if (value.length > 3) value = value.replace(/[\\]+$/, "");
  return value.toLowerCase();
}

/** True when `path` is `root` itself or lies below it (win32, case-insensitive). */
export function isWindowsPathInside(root: string, path: string): boolean {
  const rootKey = comparisonKey(root);
  const pathKey = comparisonKey(path);
  if (pathKey === rootKey) return true;
  const prefix = rootKey.endsWith("\\") ? rootKey : `${rootKey}\\`;
  return pathKey.startsWith(prefix);
}

/**
 * Classifies WSL entry points. A process started through any of these runs inside the WSL VM,
 * outside every Windows token, ACL and WFP boundary, so restricted Bash must never launch them.
 */
export function classifyWslLauncher(
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): WslLauncherClassification | undefined {
  const key = comparisonKey(path);
  const base = win32.basename(key);
  if (WSL_BINARY_NAMES.has(base)) return { kind: "wsl-binary", detail: `${base} starts the WSL VM` };

  const systemRoot = comparisonKey(windowsSystemRoot(env));
  const parent = win32.dirname(key);
  if (SYSTEM_BASH_NAMES.has(base)) {
    for (const dir of ["system32", "syswow64", "sysnative"]) {
      if (parent === `${systemRoot}\\${dir}`) return { kind: "system-bash", detail: `${dir}\\bash.exe is the WSL launcher` };
    }
  }

  if (key.includes("\\microsoft\\windowsapps\\")) {
    return { kind: "windows-apps", detail: "app execution aliases under WindowsApps can start WSL distributions" };
  }
  const localAppData = windowsEnvValue(env, "LOCALAPPDATA")
    ?? (windowsEnvValue(env, "USERPROFILE") ? win32.join(windowsEnvValue(env, "USERPROFILE")!, "AppData", "Local") : undefined);
  if (localAppData && isWindowsPathInside(win32.join(localAppData, "Microsoft", "WindowsApps"), key)) {
    return { kind: "windows-apps", detail: "app execution aliases under WindowsApps can start WSL distributions" };
  }
  for (const programFiles of programFilesRoots(env)) {
    if (isWindowsPathInside(win32.join(programFiles, "WindowsApps"), key)) {
      return { kind: "windows-apps", detail: "packaged apps under Program Files\\WindowsApps include the WSL distribution launchers" };
    }
    if (isWindowsPathInside(win32.join(programFiles, "WSL"), key)) {
      return { kind: "wsl-install", detail: "Program Files\\WSL contains the WSL service binaries" };
    }
  }
  return undefined;
}

function programFilesRoots(env: Readonly<Record<string, string | undefined>>): string[] {
  const roots = new Map<string, string>();
  for (const name of ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"]) {
    const value = windowsEnvValue(env, name);
    if (value && DRIVE_ABSOLUTE.test(value)) roots.set(comparisonKey(value), win32.normalize(value));
  }
  if (roots.size === 0) roots.set("c:\\program files", "C:\\Program Files");
  return [...roots.values()];
}

export type GitBashAssessment =
  | { ok: true; path: string; installRoot: string }
  | { ok: false; rejected: GitBashRejection; detail?: string };

/**
 * Validates one `bash.exe` candidate after resolving links: it must be a Git for Windows
 * Bash outside every workspace root and must not be any WSL entry point.
 */
export async function assessGitBashPath(
  candidate: string,
  options: { workspaceRoots: readonly string[]; host?: WindowsShellHost },
): Promise<GitBashAssessment> {
  const host = options.host ?? defaultWindowsShellHost();
  const literal = locationProblem(candidate);
  if (literal) return literal;
  const literalProblem = boundaryProblem(candidate, options.workspaceRoots, host.env);
  if (literalProblem) return literalProblem;
  if (!await host.fileExists(candidate)) return { ok: false, rejected: "not_found" };

  let resolved: string;
  try {
    resolved = await host.realpath(candidate);
  } catch (error) {
    return { ok: false, rejected: "not_found", detail: `realpath failed: ${errorMessage(error)}` };
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(resolved)) resolved = resolved.slice(4);
  const resolvedLocation = locationProblem(resolved);
  if (resolvedLocation) return { ...resolvedLocation, detail: `resolves to ${resolved}` };
  const resolvedProblem = boundaryProblem(resolved, options.workspaceRoots, host.env, await resolvedRoots(options.workspaceRoots, host));
  if (resolvedProblem) return { ...resolvedProblem, detail: `resolves to ${resolved}` };

  const installRoot = gitInstallRootForBash(resolved);
  if (!installRoot) return { ok: false, rejected: "not_git_for_windows", detail: `${resolved} is not <root>\\bin\\bash.exe or <root>\\usr\\bin\\bash.exe` };
  const msys = win32.join(installRoot, "usr", "bin", "msys-2.0.dll");
  if (options.workspaceRoots.some((root) => isWindowsPathInside(root, msys))) {
    return { ok: false, rejected: "inside_workspace", detail: `${msys} lies inside a workspace root` };
  }
  if (!await host.fileExists(msys)) return { ok: false, rejected: "not_git_for_windows", detail: `${msys} is missing` };
  return { ok: true, path: resolved, installRoot };
}

function locationProblem(path: string): Extract<GitBashAssessment, { ok: false }> | undefined {
  if (path.startsWith("\\\\") || path.startsWith("//")) {
    if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(path)) return undefined;
    return { ok: false, rejected: "untrusted_location", detail: "UNC and device paths are never trusted as the shell" };
  }
  if (!DRIVE_ABSOLUTE.test(path)) return { ok: false, rejected: "relative_path" };
  return undefined;
}

function boundaryProblem(
  path: string,
  workspaceRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  extraRoots: readonly string[] = [],
): Extract<GitBashAssessment, { ok: false }> | undefined {
  const wsl = classifyWslLauncher(path, env);
  if (wsl) return { ok: false, rejected: "wsl_launcher", detail: wsl.detail };
  if ([...workspaceRoots, ...extraRoots].some((root) => isWindowsPathInside(root, path))) {
    return { ok: false, rejected: "inside_workspace" };
  }
  return undefined;
}

async function resolvedRoots(roots: readonly string[], host: WindowsShellHost): Promise<string[]> {
  const resolved: string[] = [];
  for (const root of roots) {
    try { resolved.push(await host.realpath(root)); } catch { /* A missing root cannot hold the shell. */ }
  }
  return resolved;
}

function gitInstallRootForBash(path: string): string | undefined {
  const bin = win32.dirname(path);
  if (!["bash.exe", "sh.exe"].includes(win32.basename(path).toLowerCase()) || win32.basename(bin).toLowerCase() !== "bin") return undefined;
  const parent = win32.dirname(bin);
  if (win32.basename(parent).toLowerCase() === "usr") return win32.dirname(parent);
  return parent;
}

function gitInstallRootForGit(path: string): string | undefined {
  const dir = win32.dirname(path);
  const base = win32.basename(dir).toLowerCase();
  if (base === "cmd") return win32.dirname(dir);
  if (base !== "bin") return undefined;
  const parent = win32.dirname(dir);
  if (["mingw64", "mingw32", "clangarm64"].includes(win32.basename(parent).toLowerCase())) return win32.dirname(parent);
  return parent;
}

function bashCandidatesForRoot(root: string): string[] {
  return [win32.join(root, "bin", "bash.exe"), win32.join(root, "usr", "bin", "bash.exe")];
}

/** Finds the Git for Windows Bash without ever consulting PATH for the bare word `bash`. */
export async function locateGitBash(options: LocateGitBashOptions): Promise<GitBashLocation> {
  const host = options.host ?? defaultWindowsShellHost();
  const attempts: GitBashAttempt[] = [];
  const seen = new Set<string>();

  const tryCandidate = async (path: string, source: GitBashSource): Promise<GitBashLocation | undefined> => {
    const key = DRIVE_ABSOLUTE.test(path) ? comparisonKey(path) : path;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const assessment = await assessGitBashPath(path, { workspaceRoots: options.workspaceRoots, host });
    if (assessment.ok) return { ok: true, path: assessment.path, installRoot: assessment.installRoot, source, attempts };
    attempts.push({ path, source, rejected: assessment.rejected, ...(assessment.detail ? { detail: assessment.detail } : {}) });
    return undefined;
  };
  const tryRoot = async (root: string, source: GitBashSource): Promise<GitBashLocation | undefined> => {
    for (const candidate of bashCandidatesForRoot(root)) {
      const found = await tryCandidate(candidate, source);
      if (found) return found;
    }
    return undefined;
  };

  if (options.explicitPath !== undefined) {
    const found = await tryCandidate(options.explicitPath, "explicit");
    if (found) return found;
  }

  for (const key of GIT_FOR_WINDOWS_REGISTRY_KEYS) {
    let installPath: string | undefined;
    try { installPath = await host.queryRegistry(key, "InstallPath"); } catch { installPath = undefined; }
    if (!installPath) continue;
    const found = await tryRoot(installPath.trim(), "registry");
    if (found) return found;
  }

  for (const root of wellKnownGitRoots(host.env)) {
    const found = await tryRoot(root, "program-files");
    if (found) return found;
  }

  const pathEntries = splitWindowsPath(windowsEnvValue(host.env, "PATH") ?? "");
  for (const entry of pathEntries) {
    const gitPath = DRIVE_ABSOLUTE.test(entry) ? win32.join(entry, "git.exe") : `${entry}\\git.exe`;
    if (!DRIVE_ABSOLUTE.test(entry)) {
      if (!seen.has(gitPath)) {
        seen.add(gitPath);
        attempts.push({ path: gitPath, source: "path-git", rejected: entry.startsWith("\\\\") ? "untrusted_location" : "relative_path" });
      }
      continue;
    }
    if (options.workspaceRoots.some((root) => isWindowsPathInside(root, entry))) {
      if (await host.fileExists(gitPath)) attempts.push({ path: gitPath, source: "path-git", rejected: "inside_workspace" });
      continue;
    }
    if (!await host.fileExists(gitPath)) continue;
    let resolvedGit = gitPath;
    try { resolvedGit = await host.realpath(gitPath); } catch { continue; }
    const root = gitInstallRootForGit(resolvedGit);
    if (!root) {
      attempts.push({ path: gitPath, source: "path-git", rejected: "not_git_for_windows", detail: `cannot derive a Git for Windows root from ${resolvedGit}` });
      continue;
    }
    const found = await tryRoot(root, "path-git");
    if (found) return found;
  }

  for (const entry of pathEntries) {
    if (!DRIVE_ABSOLUTE.test(entry)) continue;
    const bashPath = win32.join(entry, "bash.exe");
    if (!await host.fileExists(bashPath)) continue;
    const found = await tryCandidate(bashPath, "path-bash");
    if (found) return found;
  }

  return { ok: false, reason: "git_bash_not_found", message: gitBashNotFoundMessage(attempts), attempts };
}

function wellKnownGitRoots(env: Readonly<Record<string, string | undefined>>): string[] {
  const roots: string[] = [];
  for (const name of ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"]) {
    const value = windowsEnvValue(env, name);
    if (value) roots.push(win32.join(value, "Git"));
  }
  if (roots.length === 0) roots.push("C:\\Program Files\\Git");
  const localAppData = windowsEnvValue(env, "LOCALAPPDATA");
  if (localAppData) roots.push(win32.join(localAppData, "Programs", "Git"));
  const profile = windowsEnvValue(env, "USERPROFILE");
  if (profile) roots.push(win32.join(profile, "scoop", "apps", "git", "current"));
  return roots;
}

function splitWindowsPath(value: string): string[] {
  return value
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1").trim())
    .filter((entry) => entry.length > 0);
}

function gitBashNotFoundMessage(attempts: readonly GitBashAttempt[]): string {
  const rejected = attempts.filter((attempt) => attempt.rejected !== "not_found" && attempt.rejected !== "relative_path");
  const detail = rejected.slice(0, 4).map((attempt) => `${attempt.path} (${attempt.rejected})`).join("; ");
  return "Git Bash (Git for Windows) was not found. Install Git for Windows (https://git-scm.com/download/win) or configure its bash.exe."
    + " WSL bash (System32\\bash.exe, wsl.exe) and a bash.exe inside the workspace are never used."
    + (detail ? ` Rejected: ${detail}.` : "");
}

export class GitBashUnavailableError extends Error {
  readonly location: Extract<GitBashLocation, { ok: false }>;

  constructor(location: Extract<GitBashLocation, { ok: false }>) {
    super(location.message);
    this.name = "GitBashUnavailableError";
    this.location = location;
  }
}

export interface GitBashLocator {
  locate(workspaceRoots: readonly string[]): Promise<GitBashLocation>;
  /** Returns the located shell or throws `GitBashUnavailableError`. */
  require(workspaceRoots: readonly string[]): Promise<Extract<GitBashLocation, { ok: true }>>;
  invalidate(): void;
}

/**
 * Caches successful lookups per workspace-root set so registry queries do not run on every
 * Bash call. Failures are never cached: installing Git takes effect on the next call.
 */
export function createGitBashLocator(options: { host?: WindowsShellHost; explicitPath?: string; ttlMs?: number; now?: () => number } = {}): GitBashLocator {
  const ttlMs = options.ttlMs ?? 60_000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; location: Extract<GitBashLocation, { ok: true }> }>();
  const locate = async (workspaceRoots: readonly string[]): Promise<GitBashLocation> => {
    const key = workspaceRoots.map((root) => (DRIVE_ABSOLUTE.test(root) ? comparisonKey(root) : root)).sort().join("\n");
    const cached = cache.get(key);
    if (cached && now() - cached.at < ttlMs) return cached.location;
    const location = await locateGitBash({
      workspaceRoots,
      ...(options.explicitPath === undefined ? {} : { explicitPath: options.explicitPath }),
      ...(options.host ? { host: options.host } : {}),
    });
    if (location.ok) cache.set(key, { at: now(), location });
    else cache.delete(key);
    return location;
  };
  return {
    locate,
    async require(workspaceRoots) {
      const location = await locate(workspaceRoots);
      if (!location.ok) throw new GitBashUnavailableError(location);
      return location;
    },
    invalidate() { cache.clear(); },
  };
}

let defaultLocator: GitBashLocator | undefined;

/**
 * Core integration point for win32 Bash: resolves the trusted Git Bash for this workspace or
 * throws `GitBashUnavailableError`. Uses a process-wide cached locator unless a host is given.
 */
export async function requireGitBash(options: LocateGitBashOptions): Promise<Extract<GitBashLocation, { ok: true }>> {
  if (options.host || options.explicitPath !== undefined) {
    const location = await locateGitBash(options);
    if (!location.ok) throw new GitBashUnavailableError(location);
    return location;
  }
  defaultLocator ??= createGitBashLocator();
  return defaultLocator.require(options.workspaceRoots);
}

let cachedDefaultHost: WindowsShellHost | undefined;

export function defaultWindowsShellHost(): WindowsShellHost {
  cachedDefaultHost ??= {
    env: process.env,
    async fileExists(path) {
      try { return (await stat(path)).isFile(); } catch { return false; }
    },
    realpath: (path) => fsRealpath(path),
    queryRegistry: (key, value) => queryWindowsRegistry(key, value, process.env),
  };
  return cachedDefaultHost;
}

/** Runs `%SystemRoot%\System32\reg.exe` by absolute path from the system directory, never via PATH. */
export function queryWindowsRegistry(
  key: string,
  value: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs = 3_000,
): Promise<string | undefined> {
  if (process.platform !== "win32") return Promise.resolve(undefined);
  const systemRoot = windowsSystemRoot(env);
  const regExe = win32.join(systemRoot, "System32", "reg.exe");
  return new Promise((resolve) => {
    try {
      execFile(regExe, ["query", key, "/v", value], { cwd: systemRoot, timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
        if (error) { resolve(undefined); return; }
        resolve(parseRegQueryValue(String(stdout), value, env));
      });
    } catch {
      resolve(undefined);
    }
  });
}

/** Parses one value line of `reg query <key> /v <name>` output. */
export function parseRegQueryValue(
  output: string,
  name: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(.+?)\s+(REG_SZ|REG_EXPAND_SZ)\s+(.*?)\s*$/.exec(line);
    if (!match || match[1]!.toLowerCase() !== name.toLowerCase()) continue;
    const raw = match[3] ?? "";
    if (match[2] === "REG_EXPAND_SZ") return raw.replace(/%([^%]+)%/g, (whole, variable: string) => windowsEnvValue(env, variable) ?? whole);
    return raw;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
