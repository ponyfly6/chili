import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import type { GitBashLocation, WindowsShellHost } from "../../windows-shell.js";
import type { SandboxLaunchRequest, SandboxPolicy } from "../contract.js";
import { createWindowsHelperBackend, WindowsSandboxBackendError, type WindowsHelperBackendOptions } from "./backend.js";
import type { WindowsHelperRunner, WindowsHelperRunResult } from "./helper-command.js";
import { WINDOWS_HELPER_FEATURES, WINDOWS_HELPER_PROBE_SCHEMA } from "./probe-report.js";

const HELPER = "C:\\Program Files\\Chili\\chili-windows-helper.exe";
const GIT_ROOT = "C:\\Program Files\\Git";
const GIT_BASH = `${GIT_ROOT}\\bin\\bash.exe`;
const WORKSPACE = "C:\\Users\\dev\\project";

function probeJson(overrides: Record<string, unknown> = {}, features: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: WINDOWS_HELPER_PROBE_SCHEMA,
    helperVersion: "0.1.0",
    osBuild: "10.0.26100",
    available: true,
    features: { ...Object.fromEntries(WINDOWS_HELPER_FEATURES.map((feature) => [feature, "supported"])), ...features },
    ...overrides,
  });
}

function shellHost(extraFiles: readonly string[] = [], links: Readonly<Record<string, string>> = {}): WindowsShellHost {
  const key = (path: string) => win32.normalize(path).toLowerCase();
  const files = new Set([
    GIT_BASH,
    `${GIT_ROOT}\\usr\\bin\\bash.exe`,
    `${GIT_ROOT}\\usr\\bin\\sh.exe`,
    `${GIT_ROOT}\\usr\\bin\\msys-2.0.dll`,
    "C:\\Windows\\System32\\bash.exe",
    ...extraFiles,
  ].map(key));
  const linkMap = new Map(Object.entries(links).map(([from, to]) => [key(from), to]));
  return {
    env: { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local", PATH: "" },
    async fileExists(path) { return files.has(key(linkMap.get(key(path)) ?? path)); },
    async realpath(path) {
      const target = linkMap.get(key(path)) ?? win32.normalize(path);
      if (!files.has(key(target))) throw new Error(`ENOENT ${path}`);
      return target;
    },
    async queryRegistry() { return undefined; },
  };
}

const gitBashFound: GitBashLocation = { ok: true, path: GIT_BASH, installRoot: GIT_ROOT, source: "program-files", attempts: [] };

function fakeRunner(result: Partial<WindowsHelperRunResult> | (() => Promise<WindowsHelperRunResult>)): WindowsHelperRunner & { calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const run: WindowsHelperRunner = async (argv) => {
    calls.push(argv);
    if (typeof result === "function") return result();
    return { exitCode: 0, stdout: probeJson(), stderr: "", timedOut: false, ...result };
  };
  return Object.assign(run, { calls });
}

function backend(options: WindowsHelperBackendOptions = {}) {
  return createWindowsHelperBackend({
    platform: "win32",
    helperPath: HELPER,
    shellHost: shellHost(),
    locateGitBash: async () => gitBashFound,
    runHelper: fakeRunner({}),
    ...options,
  });
}

function policy(overrides: Partial<SandboxPolicy["filesystem"]> = {}, network: Partial<SandboxPolicy["network"]> = {}): SandboxPolicy {
  return {
    filesystem: {
      readAll: true,
      denyRead: [],
      writeRoots: [{ path: WORKSPACE, kind: "tree" }],
      protectedObjects: [{ path: `${WORKSPACE}\\.git\\config`, kind: "file", reason: "git-control" }],
      protectedAncestors: ["C:\\Users\\dev"],
      ...overrides,
    },
    network: { loopback: [], unixSockets: [], lan: [], ...network },
  };
}

function launchRequest(overrides: Partial<SandboxLaunchRequest> = {}): SandboxLaunchRequest {
  return {
    argv: [GIT_BASH, "-c", "echo hi"],
    cwd: WORKSPACE,
    env: { PATH: "C:\\Windows\\System32", Tmp: "C:\\Users\\dev\\AppData\\Local\\Temp" },
    policy: policy({ privateTmp: "C:\\Users\\dev\\AppData\\Local\\Temp\\chili-lease-1" }),
    ...overrides,
  };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error("expected a rejection"); }, (error: unknown) => error);
}

describe("probe", () => {
  test("is unavailable off win32 without running anything", async () => {
    const runHelper = fakeRunner({});
    const capabilities = await backend({ platform: "darwin", runHelper }).probe();
    expect(capabilities).toMatchObject({ backend: "windows-helper", available: false, disabledReason: "windows-helper only runs on win32" });
    expect(capabilities.features.processTree).toBe("unsupported");
    expect(runHelper.calls).toHaveLength(0);
  });

  test("is unavailable when the helper is not installed", async () => {
    const runHelper = fakeRunner({});
    const instance = createWindowsHelperBackend({ platform: "win32", locateHelper: async () => undefined, locateGitBash: async () => gitBashFound, runHelper });
    const capabilities = await instance.probe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toContain("chili-windows-helper.exe");
    expect(runHelper.calls).toHaveLength(0);
  });

  test("is unavailable when Git Bash cannot be located", async () => {
    const runHelper = fakeRunner({});
    const capabilities = await backend({
      runHelper,
      locateGitBash: async () => ({ ok: false, reason: "git_bash_not_found", message: "Git Bash (Git for Windows) was not found.", attempts: [] }),
    }).probe();
    expect(capabilities).toMatchObject({ available: false, disabledReason: "Git Bash (Git for Windows) was not found." });
    expect(runHelper.calls).toHaveLength(0);
  });

  test("runs `<helper> probe --json` and enables only a fully supported report", async () => {
    const runHelper = fakeRunner({});
    const instance = backend({ runHelper });
    const capabilities = await instance.probe();
    expect(runHelper.calls).toEqual([[HELPER, "probe", "--json"]]);
    expect(capabilities).toMatchObject({ available: true, version: "windows-helper/0.1.0; os 10.0.26100" });
    expect(instance.lastProbe()?.report?.features.wslLaunchBlock).toBe("supported");
  });

  test.each(["partial", "unknown"])("a %s mandatory feature keeps restricted Bash disabled", async (status) => {
    const capabilities = await backend({ runHelper: fakeRunner({ stdout: probeJson({}, { processTree: status }) }) }).probe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toContain(`processTree=${status}`);
  });

  test("a timeout keeps restricted Bash disabled", async () => {
    const capabilities = await backend({ probeTimeoutMs: 1234, runHelper: fakeRunner({ timedOut: true, exitCode: null, stdout: probeJson() }) }).probe();
    expect(capabilities).toMatchObject({ available: false, disabledReason: "Windows helper probe timed out after 1234 ms" });
  });

  test("a nonzero exit reports a bounded stderr tail even with a valid report", async () => {
    const stderr = `${"x".repeat(2000)}TAIL`;
    const capabilities = await backend({ runHelper: fakeRunner({ exitCode: 3, stderr }) }).probe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toStartWith("Windows helper probe exited with code 3: ");
    expect(capabilities.disabledReason).toEndWith("TAIL");
    expect(capabilities.disabledReason!.length).toBeLessThan(600);
  });

  test("garbage output, spawn errors and thrown runners fail closed", async () => {
    expect((await backend({ runHelper: fakeRunner({ stdout: "hello" }) }).probe()).disabledReason).toContain("invalid report");
    expect((await backend({ runHelper: fakeRunner({ exitCode: null, error: "spawn ENOENT" }) }).probe()).disabledReason)
      .toBe("Windows helper could not run: spawn ENOENT");
    const thrown = await backend({ runHelper: fakeRunner(async () => { throw new Error("boom"); }) }).probe();
    expect(thrown).toMatchObject({ available: false, disabledReason: "Windows helper probe failed: boom" });
  });

  test("an aborted probe throws AbortError instead of reporting capabilities", async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await rejection(backend().probe({ signal: controller.signal }));
    expect((error as Error).name).toBe("AbortError");
  });
});

describe("prepareLaunch", () => {
  test("assembles the helper command line, launch file, env and grants", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "chili-win-backend-"));
    try {
      const instance = backend({ tmpDir: tmp });
      await instance.probe();
      const request = launchRequest({
        policy: policy(
          { privateTmp: "C:\\Users\\dev\\AppData\\Local\\Temp\\chili-lease-1" },
          {
            loopback: [{ protocol: "tcp", port: 3000, operation: "connect" }],
            unixSockets: ["C:\\Users\\dev\\agent.sock"],
            lan: [{ address: "192.168.1.5", protocol: "tcp", port: 443, operation: "connect" }],
            egressProxy: { port: 41000, leaseId: "lease-1" },
          },
        ),
      });
      const launch = await instance.prepareLaunch(request);
      expect(launch.backend).toBe("windows-helper");
      expect(launch.executable).toBe(HELPER);
      expect(launch.args.slice(0, 2)).toEqual(["run", "--launch-file"]);
      const file = launch.args[2]!;
      expect(file.startsWith(tmp)).toBe(true);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
        schema: "chili.windows-helper.launch/v1",
        argv: [GIT_BASH, "-c", "echo hi"],
        cwd: WORKSPACE,
        policy: request.policy,
      });
      expect(launch.env).toEqual({
        PATH: "C:\\Windows\\System32",
        TMP: "C:\\Users\\dev\\AppData\\Local\\Temp\\chili-lease-1",
        TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp\\chili-lease-1",
      });
      expect(launch.cwd).toBe(WORKSPACE);
      expect(launch.grants).toEqual([
        { kind: "write", label: `write tree ${WORKSPACE}` },
        { kind: "write", label: "write tree C:\\Users\\dev\\AppData\\Local\\Temp\\chili-lease-1 (private temp)" },
        { kind: "loopback", label: "loopback connect localhost:3000/TCP" },
        { kind: "unix_socket", label: "unix socket C:\\Users\\dev\\agent.sock" },
        { kind: "lan", label: "lan connect 192.168.1.5:443/TCP" },
        { kind: "internet", label: "internet via managed proxy localhost:41000 (lease lease-1)" },
      ]);

      await launch.cleanup();
      await launch.cleanup();
      await expect(stat(file)).rejects.toThrow();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("runs a probe first and refuses with backend_unavailable when it fails", async () => {
    const runHelper = fakeRunner({ stdout: probeJson({}, { offlineByDefault: "partial" }) });
    const error = await rejection(backend({ runHelper }).prepareLaunch(launchRequest()));
    expect(error).toBeInstanceOf(WindowsSandboxBackendError);
    expect((error as WindowsSandboxBackendError).kind).toBe("backend_unavailable");
    expect((error as Error).message).toContain("offlineByDefault=partial");
    expect(runHelper.calls).toHaveLength(1);
  });

  test.each([
    ["WSL System32 bash", ["C:\\Windows\\System32\\bash.exe", "-c", "id"], "WSL launchers"],
    ["wsl.exe", ["C:\\Windows\\System32\\wsl.exe", "-e", "sh"], "WSL launchers"],
    ["a relative shell", ["bash", "-c", "id"], "absolute Windows path"],
    ["an empty argv", [], "argv is empty"],
    ["a workspace bash.exe", [`${WORKSPACE}\\tools\\git\\bin\\bash.exe`, "-c", "id"], "inside_workspace"],
    ["a non-Git bash", ["D:\\cygwin\\bin\\bash.exe", "-c", "id"], "not_found"],
  ])("rejects %s as unsupported_target", async (_name, argv, message) => {
    const tmp = await mkdtemp(join(tmpdir(), "chili-win-backend-"));
    try {
      const instance = backend({
        tmpDir: tmp,
        shellHost: shellHost([`${WORKSPACE}\\tools\\git\\bin\\bash.exe`, `${WORKSPACE}\\tools\\git\\usr\\bin\\msys-2.0.dll`]),
      });
      const error = await rejection(instance.prepareLaunch(launchRequest({ argv })));
      expect(error).toBeInstanceOf(WindowsSandboxBackendError);
      expect((error as WindowsSandboxBackendError).kind).toBe("unsupported_target");
      expect((error as Error).message).toContain(message);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("rejects a Git Bash planted in an extra write root or the private temp dir", async () => {
    const extra = "D:\\scratch";
    const planted = [`${extra}\\git\\bin\\bash.exe`, `${extra}\\git\\usr\\bin\\msys-2.0.dll`];
    const instance = backend({ shellHost: shellHost(planted) });
    const error = await rejection(instance.prepareLaunch(launchRequest({
      argv: [`${extra}\\git\\bin\\bash.exe`],
      policy: policy({ writeRoots: [{ path: WORKSPACE, kind: "tree" }, { path: extra, kind: "tree" }] }),
    })));
    expect((error as WindowsSandboxBackendError).kind).toBe("unsupported_target");
  });

  test("pins the resolved Git Bash path and accepts Git's sh.exe", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "chili-win-backend-"));
    try {
      const instance = backend({ tmpDir: tmp, shellHost: shellHost([], { "C:\\Tools\\bash.exe": `${GIT_ROOT}\\usr\\bin\\bash.exe` }) });
      const linked = await instance.prepareLaunch(launchRequest({ argv: ["C:\\Tools\\bash.exe", "-c", "true"] }));
      // C:\Tools\bash.exe itself is not <root>\bin\bash.exe, but it resolves to Git's usr\bin\bash.exe.
      expect(JSON.parse(await readFile(linked.args[2]!, "utf8")).argv[0]).toBe(`${GIT_ROOT}\\usr\\bin\\bash.exe`);
      await linked.cleanup();

      const sh = await instance.prepareLaunch(launchRequest({ argv: [`${GIT_ROOT}\\usr\\bin\\sh.exe`, "-c", "true"] }));
      expect(JSON.parse(await readFile(sh.args[2]!, "utf8")).argv[0]).toBe(`${GIT_ROOT}\\usr\\bin\\sh.exe`);
      await sh.cleanup();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("passes non-shell executables through unchanged", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "chili-win-backend-"));
    try {
      const launch = await backend({ tmpDir: tmp }).prepareLaunch(launchRequest({ argv: [`${GIT_ROOT}\\cmd\\git.exe`, "status"] }));
      expect(JSON.parse(await readFile(launch.args[2]!, "utf8")).argv).toEqual([`${GIT_ROOT}\\cmd\\git.exe`, "status"]);
      await launch.cleanup();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("throws AbortError for an aborted request without writing a launch file", async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await rejection(backend().prepareLaunch(launchRequest({ signal: controller.signal })));
    expect((error as Error).name).toBe("AbortError");
  });
});

describe.skipIf(process.platform === "win32")("default helper runner (real processes)", () => {
  async function withScript(body: string, run: (path: string, dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "chili-win-helper-"));
    try {
      const path = join(dir, "fake-helper");
      await writeFile(path, `#!/bin/sh\n${body}\n`, "utf8");
      await chmod(path, 0o755);
      await run(path, dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const realBackend = (helperPath: string, probeTimeoutMs = 5_000) => createWindowsHelperBackend({
    platform: "win32",
    helperPath,
    probeTimeoutMs,
    shellHost: shellHost(),
    locateGitBash: async () => gitBashFound,
  });

  test("parses the JSON a real helper process prints for `probe --json`", async () => {
    await withScript("", async (path, dir) => {
      const argvLog = join(dir, "argv.txt");
      await writeFile(path, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvLog}'\ncat <<'EOF'\n${probeJson()}\nEOF\n`, "utf8");
      const capabilities = await realBackend(path).probe();
      expect(capabilities.available).toBe(true);
      expect(await readFile(argvLog, "utf8")).toBe("probe\n--json\n");
    });
  });

  test("times out a helper that never answers", async () => {
    await withScript("exec sleep 5", async (path) => {
      const started = Date.now();
      const capabilities = await realBackend(path, 150).probe();
      expect(capabilities).toMatchObject({ available: false, disabledReason: "Windows helper probe timed out after 150 ms" });
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  });

  test("rejects garbage output and surfaces stderr of a failing helper", async () => {
    await withScript("echo 'not json at all'", async (path) => {
      expect((await realBackend(path).probe()).disabledReason).toContain("invalid report");
    });
    await withScript("echo 'missing token privilege' >&2\nexit 4", async (path) => {
      expect((await realBackend(path).probe()).disabledReason).toBe("Windows helper probe exited with code 4: missing token privilege");
    });
  });

  test("reports a helper path that cannot be executed", async () => {
    const capabilities = await realBackend(join(tmpdir(), "chili-no-such-helper", "helper.exe")).probe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toContain("could not run");
  });
});
