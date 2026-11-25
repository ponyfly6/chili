import { describe, expect, test } from "bun:test";
import { win32 } from "node:path";
import {
  assessGitBashPath,
  classifyWslLauncher,
  createGitBashLocator,
  GitBashUnavailableError,
  isWindowsPathInside,
  locateGitBash,
  parseRegQueryValue,
  requireGitBash,
  type WindowsShellHost,
} from "./windows-shell.js";

const BASE_ENV = {
  SystemRoot: "C:\\Windows",
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
  USERPROFILE: "C:\\Users\\dev",
  PATH: "",
};

interface FakeWindows {
  files?: readonly string[];
  links?: Readonly<Record<string, string>>;
  registry?: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string | undefined>>;
}

/** An in-memory Windows host: case-insensitive paths, symlink map, registry map, call log. */
function fakeHost(fake: FakeWindows): WindowsShellHost & { registryQueries: string[] } {
  const key = (path: string) => win32.normalize(path).toLowerCase();
  const files = new Set((fake.files ?? []).map(key));
  const links = new Map(Object.entries(fake.links ?? {}).map(([from, to]) => [key(from), to]));
  const registryQueries: string[] = [];
  const resolve = (path: string): string => links.get(key(path)) ?? win32.normalize(path);
  return {
    env: { ...BASE_ENV, ...fake.env },
    registryQueries,
    async fileExists(path) { return files.has(key(resolve(path))); },
    async realpath(path) {
      const target = resolve(path);
      if (!files.has(key(target)) && ![...files].some((file) => file.startsWith(`${key(target)}\\`))) {
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      }
      return target;
    },
    async queryRegistry(registryKey, value) {
      registryQueries.push(`${registryKey}:${value}`);
      return fake.registry?.[registryKey];
    },
  };
}

function gitInstall(root: string): string[] {
  return [
    win32.join(root, "bin", "bash.exe"),
    win32.join(root, "usr", "bin", "bash.exe"),
    win32.join(root, "usr", "bin", "msys-2.0.dll"),
    win32.join(root, "cmd", "git.exe"),
  ];
}

const WORKSPACE = "C:\\Users\\dev\\project";

describe("locateGitBash", () => {
  test("finds the standard Program Files install and prefers bin\\bash.exe", async () => {
    const host = fakeHost({ files: gitInstall("C:\\Program Files\\Git") });
    const location = await locateGitBash({ workspaceRoots: [WORKSPACE], host });
    expect(location).toMatchObject({
      ok: true,
      path: "C:\\Program Files\\Git\\bin\\bash.exe",
      installRoot: "C:\\Program Files\\Git",
      source: "program-files",
    });
  });

  test("uses the Git for Windows registry InstallPath before well-known folders", async () => {
    const host = fakeHost({
      files: [...gitInstall("D:\\Tools\\Git"), ...gitInstall("C:\\Program Files\\Git")],
      registry: { "HKCU\\SOFTWARE\\GitForWindows": "D:\\Tools\\Git" },
    });
    const location = await locateGitBash({ workspaceRoots: [WORKSPACE], host });
    expect(location).toMatchObject({ ok: true, path: "D:\\Tools\\Git\\bin\\bash.exe", source: "registry" });
    expect(host.registryQueries).toEqual([
      "HKLM\\SOFTWARE\\GitForWindows:InstallPath",
      "HKCU\\SOFTWARE\\GitForWindows:InstallPath",
    ]);
  });

  test("falls back to usr\\bin\\bash.exe when the bin launcher is missing", async () => {
    const root = "C:\\Program Files\\Git";
    const host = fakeHost({ files: gitInstall(root).filter((file) => !file.endsWith("\\bin\\bash.exe") || file.includes("\\usr\\")) });
    const location = await locateGitBash({ workspaceRoots: [WORKSPACE], host });
    expect(location).toMatchObject({ ok: true, path: `${root}\\usr\\bin\\bash.exe`, installRoot: root });
  });

  test("derives the install root from git.exe on PATH like `where git`", async () => {
    const host = fakeHost({
      files: gitInstall("E:\\PortableGit"),
      env: { PATH: "C:\\Windows\\System32;E:\\PortableGit\\cmd" },
    });
    const location = await locateGitBash({ workspaceRoots: [WORKSPACE], host });
    expect(location).toMatchObject({ ok: true, path: "E:\\PortableGit\\bin\\bash.exe", source: "path-git" });
  });

  test("derives the root from mingw64\\bin\\git.exe", async () => {
    const host = fakeHost({
      files: [...gitInstall("E:\\G"), "E:\\G\\mingw64\\bin\\git.exe"],
      env: { PATH: "E:\\G\\mingw64\\bin" },
    });
    expect(await locateGitBash({ workspaceRoots: [], host })).toMatchObject({ ok: true, installRoot: "E:\\G", source: "path-git" });
  });

  test("rejects WSL System32\\bash.exe found on PATH and reports it", async () => {
    const host = fakeHost({
      files: ["C:\\Windows\\System32\\bash.exe", "C:\\Windows\\System32\\wsl.exe"],
      env: { PATH: "C:\\Windows\\System32" },
    });
    const location = await locateGitBash({ workspaceRoots: [WORKSPACE], host });
    expect(location.ok).toBe(false);
    if (location.ok) return;
    expect(location.reason).toBe("git_bash_not_found");
    expect(location.attempts).toContainEqual(expect.objectContaining({
      path: "C:\\Windows\\System32\\bash.exe",
      source: "path-bash",
      rejected: "wsl_launcher",
    }));
    expect(location.message).toContain("WSL bash");
  });

  test("never uses a bash.exe or git.exe planted in the workspace, even first on PATH", async () => {
    const planted = gitInstall(`${WORKSPACE}\\tools\\git`);
    const host = fakeHost({
      files: [...planted, ...gitInstall("C:\\Program Files\\Git")],
      env: { PATH: `${WORKSPACE}\\tools\\git\\cmd;${WORKSPACE}\\tools\\git\\bin` },
    });
    const location = await locateGitBash({ workspaceRoots: [WORKSPACE], host });
    expect(location).toMatchObject({ ok: true, path: "C:\\Program Files\\Git\\bin\\bash.exe" });

    const onlyPlanted = fakeHost({
      files: planted,
      env: { PATH: `${WORKSPACE}\\tools\\git\\cmd;${WORKSPACE}\\tools\\git\\bin` },
    });
    const refused = await locateGitBash({ workspaceRoots: [WORKSPACE], host: onlyPlanted });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.attempts.map((attempt) => attempt.rejected)).toContain("inside_workspace");
    expect(refused.attempts.every((attempt) => !attempt.path.toLowerCase().startsWith(WORKSPACE.toLowerCase()) || attempt.rejected === "inside_workspace")).toBe(true);
  });

  test("rejects a workspace bash.exe given as the explicit path, case-insensitively", async () => {
    const host = fakeHost({ files: gitInstall("c:\\users\\DEV\\Project\\git") });
    const location = await locateGitBash({
      workspaceRoots: [WORKSPACE],
      explicitPath: "c:\\users\\DEV\\Project\\git\\bin\\bash.exe",
      host,
    });
    expect(location.ok).toBe(false);
    if (location.ok) return;
    expect(location.attempts[0]).toMatchObject({ source: "explicit", rejected: "inside_workspace" });
  });

  test("rejects a symlink outside the workspace that resolves into it", async () => {
    const host = fakeHost({
      files: gitInstall(`${WORKSPACE}\\evil`),
      links: { "D:\\Git\\bin\\bash.exe": `${WORKSPACE}\\evil\\bin\\bash.exe` },
    });
    const assessment = await assessGitBashPath("D:\\Git\\bin\\bash.exe", { workspaceRoots: [WORKSPACE], host });
    expect(assessment).toMatchObject({ ok: false, rejected: "inside_workspace" });
  });

  test("rejects a symlink that resolves to the WSL launcher", async () => {
    const host = fakeHost({
      files: ["C:\\Windows\\System32\\bash.exe"],
      links: { "D:\\Git\\bin\\bash.exe": "C:\\Windows\\System32\\bash.exe" },
    });
    expect(await assessGitBashPath("D:\\Git\\bin\\bash.exe", { workspaceRoots: [], host }))
      .toMatchObject({ ok: false, rejected: "wsl_launcher" });
  });

  test("rejects relative, UNC and device paths and non-Git bash builds", async () => {
    const host = fakeHost({ files: ["D:\\cygwin\\bin\\bash.exe"] });
    expect(await assessGitBashPath("bash.exe", { workspaceRoots: [], host })).toMatchObject({ rejected: "relative_path" });
    expect(await assessGitBashPath("\\Git\\bin\\bash.exe", { workspaceRoots: [], host })).toMatchObject({ rejected: "relative_path" });
    expect(await assessGitBashPath("\\\\server\\share\\Git\\bin\\bash.exe", { workspaceRoots: [], host })).toMatchObject({ rejected: "untrusted_location" });
    expect(await assessGitBashPath("\\\\.\\pipe\\bash.exe", { workspaceRoots: [], host })).toMatchObject({ rejected: "untrusted_location" });
    expect(await assessGitBashPath("D:\\cygwin\\bin\\bash.exe", { workspaceRoots: [], host })).toMatchObject({ rejected: "not_git_for_windows" });
    expect(await assessGitBashPath("D:\\missing\\bin\\bash.exe", { workspaceRoots: [], host })).toMatchObject({ rejected: "not_found" });
  });

  test("records relative PATH entries instead of resolving them against cwd", async () => {
    const host = fakeHost({ files: [], env: { PATH: ".;tools\\git\\cmd;\"C:\\Quoted Dir\"" } });
    const location = await locateGitBash({ workspaceRoots: [WORKSPACE], host });
    expect(location.ok).toBe(false);
    if (location.ok) return;
    expect(location.attempts).toContainEqual({ path: ".\\git.exe", source: "path-git", rejected: "relative_path" });
    expect(location.attempts).toContainEqual({ path: "tools\\git\\cmd\\git.exe", source: "path-git", rejected: "relative_path" });
  });

  test("reads environment names case-insensitively", async () => {
    const host = fakeHost({ files: gitInstall("F:\\Apps\\Git") });
    const location = await locateGitBash({
      workspaceRoots: [],
      host: { ...host, env: { programfiles: "F:\\Apps", systemroot: "C:\\Windows" } },
    });
    expect(location).toMatchObject({ ok: true, installRoot: "F:\\Apps\\Git" });
  });
});

describe("classifyWslLauncher", () => {
  test.each([
    ["C:\\Windows\\System32\\wsl.exe", "wsl-binary"],
    ["C:\\Windows\\System32\\WSL", "wsl-binary"],
    ["D:\\copies\\wslhost.exe", "wsl-binary"],
    ["C:\\Windows\\System32\\bash.exe", "system-bash"],
    ["c:\\windows\\sysnative\\BASH.EXE", "system-bash"],
    ["C:\\Windows\\SysWOW64\\bash", "system-bash"],
    ["C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\ubuntu.exe", "windows-apps"],
    ["C:\\Users\\other\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe", "windows-apps"],
    ["C:\\Program Files\\WindowsApps\\CanonicalGroupLimited.Ubuntu_1\\ubuntu.exe", "windows-apps"],
    ["C:\\Program Files\\WSL\\wslservice.exe", "wsl-binary"],
    ["C:\\Program Files\\WSL\\msrdc.exe", "wsl-install"],
  ])("%s is %s", (path, kind) => {
    expect(classifyWslLauncher(path, BASE_ENV)?.kind).toBe(kind as never);
  });

  test("does not flag Git Bash or ordinary tools", () => {
    expect(classifyWslLauncher("C:\\Program Files\\Git\\bin\\bash.exe", BASE_ENV)).toBeUndefined();
    expect(classifyWslLauncher("C:\\Windows\\System32\\cmd.exe", BASE_ENV)).toBeUndefined();
    expect(classifyWslLauncher("C:\\Windows\\bash.exe", BASE_ENV)).toBeUndefined();
  });

  test("honors a non-default SystemRoot", () => {
    expect(classifyWslLauncher("D:\\WINNT\\System32\\bash.exe", { SystemRoot: "D:\\WINNT" })?.kind).toBe("system-bash");
  });
});

describe("helpers", () => {
  test("isWindowsPathInside is case-insensitive and segment-aware", () => {
    expect(isWindowsPathInside("C:\\Work\\Repo", "c:/work/repo/bin/bash.exe")).toBe(true);
    expect(isWindowsPathInside("C:\\Work\\Repo\\", "C:\\Work\\Repo")).toBe(true);
    expect(isWindowsPathInside("C:\\Work\\Repo", "C:\\Work\\Repo2\\bash.exe")).toBe(false);
    expect(isWindowsPathInside("C:\\", "C:\\anything")).toBe(true);
    expect(isWindowsPathInside("C:\\Work", "\\\\?\\C:\\Work\\x")).toBe(true);
  });

  test("parseRegQueryValue reads REG_SZ and expands REG_EXPAND_SZ", () => {
    const output = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\GitForWindows\r\n    InstallPath    REG_SZ    C:\\Program Files\\Git\r\n\r\n";
    expect(parseRegQueryValue(output, "InstallPath")).toBe("C:\\Program Files\\Git");
    expect(parseRegQueryValue("    InstallPath    REG_EXPAND_SZ    %LOCALAPPDATA%\\Programs\\Git", "InstallPath", BASE_ENV))
      .toBe("C:\\Users\\dev\\AppData\\Local\\Programs\\Git");
    expect(parseRegQueryValue("    Other    REG_SZ    x", "InstallPath")).toBeUndefined();
  });

  test("the cached locator reuses successes but re-queries after a failure", async () => {
    const files: string[] = [];
    const base = fakeHost({ files: [] });
    let queries = 0;
    const host: WindowsShellHost = {
      ...base,
      async fileExists(path) { return files.some((file) => file.toLowerCase() === win32.normalize(path).toLowerCase()); },
      async realpath(path) { return win32.normalize(path); },
      async queryRegistry() { queries += 1; return undefined; },
    };
    const locator = createGitBashLocator({ host });
    expect((await locator.locate([WORKSPACE])).ok).toBe(false);
    files.push(...gitInstall("C:\\Program Files\\Git"));
    expect((await locator.locate([WORKSPACE])).ok).toBe(true);
    const afterSuccess = queries;
    expect((await locator.require([WORKSPACE])).path).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
    expect(queries).toBe(afterSuccess);
    locator.invalidate();
    await locator.locate([WORKSPACE]);
    expect(queries).toBeGreaterThan(afterSuccess);
  });

  test("requireGitBash throws a structured GitBashUnavailableError", async () => {
    const host = fakeHost({ files: ["C:\\Windows\\System32\\bash.exe"], env: { PATH: "C:\\Windows\\System32" } });
    const failure = await requireGitBash({ workspaceRoots: [WORKSPACE], host }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(GitBashUnavailableError);
    expect((failure as GitBashUnavailableError).location.reason).toBe("git_bash_not_found");
    expect((failure as GitBashUnavailableError).location.attempts.some((attempt) => attempt.rejected === "wsl_launcher")).toBe(true);
  });
});

/** The real host, Windows only (run by .github/workflows/windows-spike.yml). */
describe.skipIf(process.platform !== "win32")("locateGitBash on a real Windows host", () => {
  test("finds Git for Windows bash and never System32\\bash.exe", async () => {
    const location = await locateGitBash({ workspaceRoots: [process.cwd()] });
    expect(location.ok).toBe(true);
    if (!location.ok) return;
    expect(classifyWslLauncher(location.path)).toBeUndefined();
    expect(isWindowsPathInside(process.cwd(), location.path)).toBe(false);
    expect(win32.basename(location.path).toLowerCase()).toBe("bash.exe");
  });

  test("treats the real System32 bash.exe and wsl.exe as WSL launchers", () => {
    const system32 = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    expect(classifyWslLauncher(win32.join(system32, "bash.exe"))?.kind).toBe("system-bash");
    expect(classifyWslLauncher(win32.join(system32, "wsl.exe"))?.kind).toBe("wsl-binary");
  });
});
