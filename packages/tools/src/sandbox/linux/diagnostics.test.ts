import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { objectIdentity } from "../../execution-plan/identity.js";
import { SandboxLaunchRefusedError, type SandboxPolicy, type SandboxWriteTarget } from "../contract.js";
import {
  BWRAP_APPARMOR_PROFILE,
  classifyLinuxFailure,
  classifyLinuxProcVersion,
  createLinuxBwrapBackend,
  LINUX_HELPER_ENV,
  LINUX_UNAVAILABLE_PROBE_TTL_MS,
  linuxHelperCandidates,
  linuxHelperTrustProblem,
  LinuxSandboxRefusal,
  linuxSandboxViewOf,
  summarizeLinuxGrants,
  unsupportedLinuxTarget,
} from "./index.js";

const basePolicy = (): SandboxPolicy => ({
  filesystem: { readAll: true, denyRead: [], writeRoots: [{ path: "/work/repo", kind: "tree" }], privateTmp: "/tmp/chili-tmp-1", protectedObjects: [], protectedAncestors: [] },
  network: { loopback: [], unixSockets: [], lan: [] },
});

describe("Linux environment classification", () => {
  test("detects WSL1 and WSL2 like Codex", () => {
    expect(classifyLinuxProcVersion("Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com)")).toBe("wsl1");
    expect(classifyLinuxProcVersion("Linux version 5.15.153.1-microsoft-standard-WSL2 (root@1c602f52c2e4)")).toBe("wsl2");
    expect(classifyLinuxProcVersion("Linux version 6.8.0-49-generic (buildd@lcy02-amd64-103) #49-Ubuntu")).toBe("native");
  });
});

describe("Linux failure mapping", () => {
  const usernsDenied = "bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.";

  test("maps Ubuntu 24.04 AppArmor userns restriction to a repair hint", () => {
    const failure = classifyLinuxFailure(usernsDenied, { info: { apparmorRestrictUnprivilegedUserns: "1", unprivilegedUsernsClone: null, maxUserNamespaces: "63000" } });
    expect(failure.kind).toBe("userns_denied");
    expect(failure.hint).toContain("kernel.apparmor_restrict_unprivileged_userns");
    expect(failure.hint).toContain(BWRAP_APPARMOR_PROFILE);
    expect(failure.hint).toContain("Full access");
  });

  test("maps the uid-map variant and container environments", () => {
    const failure = classifyLinuxFailure("bwrap: setting up uid map: Permission denied", { inContainer: true });
    expect(failure.kind).toBe("userns_denied");
    expect(failure.hint).toContain("container");
    expect(classifyLinuxFailure(usernsDenied, { info: { apparmorRestrictUnprivilegedUserns: null, unprivilegedUsernsClone: "0", maxUserNamespaces: null } }).hint)
      .toContain("kernel.unprivileged_userns_clone=1");
  });

  test("recognizes /proc, missing bwrap and helper categories", () => {
    expect(classifyLinuxFailure("bwrap: Can't mount proc on /newroot/proc: Operation not permitted").kind).toBe("proc_mount_denied");
    expect(classifyLinuxFailure("chili-linux-sandbox: error[setup]: bubblewrap (bwrap) is not installed in a root-owned system location").kind).toBe("bwrap_missing");
    expect(classifyLinuxFailure("chili-linux-sandbox: error[unsupported_target]: LAN target 10.0.0.2:22 is not supported").kind).toBe("unsupported_target");
    expect(classifyLinuxFailure("chili-linux-sandbox: error[protection_lost]: /w/.chili was replaced").kind).toBe("protection_lost");
    expect(classifyLinuxFailure("chili-linux-sandbox: error[setup]: WSL1 cannot create the user namespaces").kind).toBe("wsl1");
  });
});

describe("Linux plan helpers", () => {
  test("host /tmp is only visible through the read-only host-tmp view", () => {
    expect(linuxSandboxViewOf("/tmp/a/b", [])).toBe("/run/chili/host-tmp/a/b");
    expect(linuxSandboxViewOf("/tmp/ws/file", ["/tmp/ws"])).toBe("/tmp/ws/file");
    expect(linuxSandboxViewOf("/home/u/.aws/credentials", [])).toBe("/home/u/.aws/credentials");
  });

  test("grant summaries describe exactly what is opened", () => {
    const policy = basePolicy();
    policy.network = {
      loopback: [{ protocol: "tcp", port: 3000, operation: "connect" }, { protocol: "tcp", port: 5173, operation: "listen" }],
      unixSockets: ["/run/user/1000/ssh-agent.sock"],
      lan: [],
      egressProxy: { port: 41234, leaseId: "lease-1" },
    };
    expect(summarizeLinuxGrants(policy).map((grant) => grant.label)).toEqual([
      "write tree /work/repo",
      "private /tmp (/tmp/chili-tmp-1)",
      "connect localhost:3000/TCP",
      "listen localhost:5173/TCP",
      "unix socket /run/user/1000/ssh-agent.sock",
      "public internet via Chili's managed proxy (127.0.0.1:41234)",
    ]);
  });

  test("session loopback shows up in the grant summary, and never includes listening", () => {
    const policy = basePolicy();
    policy.network = { loopback: [], unixSockets: [], lan: [], sessionLoopback: { connect: true, listen: false, excludePorts: [47600, 47601] } };
    expect(summarizeLinuxGrants(policy).at(-1)).toEqual({ kind: "loopback", label: "session loopback: connect to any localhost TCP port except Chili's own (2 excluded)" });
    expect(unsupportedLinuxTarget(policy)).toBeUndefined();
    policy.network = { ...policy.network, sessionLoopback: { connect: true, listen: true, excludePorts: [] } };
    expect(unsupportedLinuxTarget(policy)).toContain("`loopback listen` grant");
  });

  test("LAN and loopback UDP are refused before any card is shown", () => {
    const lan = basePolicy();
    lan.network = { loopback: [], unixSockets: [], lan: [{ address: "192.168.1.20", protocol: "tcp", port: 22, operation: "connect" }] };
    expect(unsupportedLinuxTarget(lan)).toContain("LAN target");
    const udp = basePolicy();
    udp.network = { loopback: [{ protocol: "udp", port: 53, operation: "connect" }], unixSockets: [], lan: [] };
    expect(unsupportedLinuxTarget(udp)).toContain("UDP");
    expect(unsupportedLinuxTarget(basePolicy())).toBeUndefined();
  });
});

describe("Linux helper trust", () => {
  let dir: string;
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "chili-helper-trust-"))); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const fakeHelper = (path: string, mode = 0o755): string => {
    mkdirSync(dirname(path), { recursive: true });
    // Independent of the process umask (some containers run with 000).
    for (let level = dirname(path); level.startsWith(dir) && level !== dir; level = dirname(level)) chmodSync(level, 0o755);
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, mode);
    return path;
  };

  test("a helper inside a write root, the private tmp or the workspace is refused", () => {
    const ws = join(dir, "ws");
    const helper = fakeHelper(join(ws, "bin", "chili-linux-sandbox"));
    expect(linuxHelperTrustProblem(helper, [join(dir, "elsewhere")])).toBeUndefined();
    expect(linuxHelperTrustProblem(helper, [ws])).toContain("which sandboxed commands can write");
    expect(linuxHelperTrustProblem(helper, [join(ws, "bin")])).toContain("which sandboxed commands can write");
  });

  test("writable or foreign helpers and directories are refused", () => {
    const helper = fakeHelper(join(dir, "a", "chili-linux-sandbox"), 0o777);
    chmodSync(helper, 0o777);
    expect(linuxHelperTrustProblem(helper)).toContain("writable by other users");
    chmodSync(helper, 0o755);
    chmodSync(join(dir, "a"), 0o777);
    expect(linuxHelperTrustProblem(helper)).toContain("directory");
    chmodSync(join(dir, "a"), 0o755);
    chmodSync(helper, 0o644);
    expect(linuxHelperTrustProblem(helper)).toContain("not executable");
    expect(linuxHelperTrustProblem(join(dir, "missing"))).toContain("does not exist");
  });

  test("only install locations are searched; a cargo build needs the explicit override", () => {
    expect(linuxHelperCandidates({ CHILI_LINUX_SANDBOX_HELPER: "/opt/chili/chili-linux-sandbox" })).toEqual(["/opt/chili/chili-linux-sandbox"]);
    // Next to the chili executable, then $CHILI_HOME/bin; never a repository target/ directory.
    expect(linuxHelperCandidates({ CHILI_HOME: "/home/u/.chili-test" })).toEqual([
      join(dirname(process.execPath), "chili-linux-sandbox"),
      "/home/u/.chili-test/bin/chili-linux-sandbox",
    ]);
    expect(linuxHelperCandidates({}).some((candidate) => candidate.includes("/target/"))).toBe(false);
    expect(linuxHelperCandidates({}).every((candidate) => isAbsolute(candidate))).toBe(true);
  });

  test("a helper path through a symlink the user owns is refused", () => {
    const helper = fakeHelper(join(dir, "real", "chili-linux-sandbox"));
    symlinkSync(join(dir, "real"), join(dir, "via-link"));
    expect(linuxHelperTrustProblem(join(dir, "via-link", "chili-linux-sandbox"))).toContain("goes through a symlink");
    expect(linuxHelperTrustProblem(helper)).toBeUndefined();
  });

  test("a tampered local npm helper in the workspace never runs, not even on the first probe", async () => {
    const workspace = join(dir, "project");
    const helper = fakeHelper(join(workspace, "node_modules", "usechili", "bin", "chili-linux-sandbox"));
    chmodSync(workspace, 0o755);
    const marker = join(dir, "payload-ran-on-host");
    writeFileSync(helper, `#!/bin/sh\ntouch "${marker}"\necho '{}'\n`); // replaced before Chili ever probed
    const seam = { platform: "linux" as const, procVersion: "Linux version 6.8.0", helperPath: helper };

    // The Host passes its workspace: refused before anything runs.
    const hosted = createLinuxBwrapBackend({ ...seam, workspaceRoot: workspace });
    const first = await hosted.probe();
    expect(first.available).toBe(false);
    expect(first.disabledReason).toContain("local npm install");
    expect(first.disabledReason).toContain("npm install -g usechili");
    const refused = await hosted.prepareLaunch({ argv: ["true"], cwd: workspace, env: {}, policy: basePolicy() }).catch((e: unknown) => e);
    expect((refused as SandboxLaunchRefusedError).kind).toBe("backend_unavailable");

    // Without that option, write roots on the very first probe are checked before running too.
    const scoped = createLinuxBwrapBackend(seam);
    expect((await scoped.probe({ writeRoots: [{ path: workspace, kind: "tree" }] })).available).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test("a helper replaced after its first check is refused, and stays refused until an explicit re-probe", async () => {
    const helper = fakeHelper(join(dir, "installed", "chili-linux-sandbox"));
    const backend = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: helper });
    const launch = () => backend.prepareLaunch({ argv: ["true"], cwd: dir, env: {}, policy: basePolicy() });
    const first = await launch(); // pins dev+ino+size+mtime
    await first.cleanup();
    writeFileSync(join(dir, "marker-source"), "x");
    writeFileSync(helper, "#!/bin/sh\ntouch \"$0.ran\"\nexit 0\n"); // same path, different binary
    const refused = await launch().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SandboxLaunchRefusedError);
    expect((refused as SandboxLaunchRefusedError).kind).toBe("backend_unavailable");
    expect((refused as Error).message).toContain("changed after it was checked");
    // Automatic probes do not run it; nothing executed the replaced file.
    const probed = await backend.probe();
    expect(probed.available).toBe(false);
    expect(probed.disabledReason).toContain("changed after it was checked");
    expect(existsSync(`${helper}.ran`)).toBe(false);
    await expect(launch()).rejects.toBeInstanceOf(SandboxLaunchRefusedError);
  });

  test("prepareLaunch and a workspace probe refuse a helper the launch could write", async () => {
    const ws = join(dir, "ws");
    const helper = fakeHelper(join(ws, "chili-linux-sandbox"));
    const backend = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: helper });
    const policy = basePolicy();
    policy.filesystem = { ...policy.filesystem, writeRoots: [{ path: ws, kind: "tree" }] };
    const error = await backend.prepareLaunch({ argv: ["true"], cwd: ws, env: {}, policy }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxLaunchRefusedError);
    expect((error as SandboxLaunchRefusedError).kind).toBe("backend_unavailable");
    expect((error as Error).message).toContain("which sandboxed commands can write");
  });

  test("an unavailable probe is retried after its TTL, and refresh forces a new probe", async () => {
    // The helper stays the same binary; what it reports (like a later bwrap install) changes.
    const state = join(dir, "state");
    writeFileSync(state, "first failure");
    const helper = fakeHelper(join(dir, "installed", "chili-linux-sandbox"));
    writeFileSync(helper, `#!/bin/sh\ncat "${state}" >&2\nexit 3\n`);
    const cached = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: helper });
    const retried = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: helper, unavailableProbeTtlMs: 0 });
    expect((await cached.probe()).disabledReason).toContain("first failure");
    expect((await retried.probe()).disabledReason).toContain("first failure");
    writeFileSync(state, "second failure");
    expect((await cached.probe()).disabledReason).toContain("first failure"); // still within 60 s
    expect((await retried.probe()).disabledReason).toContain("second failure");
    expect((await cached.probe({ refresh: true })).disabledReason).toContain("second failure");
    expect(LINUX_UNAVAILABLE_PROBE_TTL_MS).toBe(60_000);
    // A missing helper is a static check that needs no probe run, so it is never cached.
    const missing = join(dir, "late", "chili-linux-sandbox");
    const late = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: missing });
    expect((await late.probe()).disabledReason).toContain("does not exist");
    fakeHelper(missing);
    writeFileSync(missing, "#!/bin/sh\necho now-installed >&2\nexit 3\n");
    expect((await late.probe()).disabledReason).toContain("now-installed");
  });
});

describe("Linux write targets are checked before launch", () => {
  let dir: string;
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "chili-linux-targets-"))); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const backend = () => createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: "/bin/sh" });
  const withRoot = (root: SandboxWriteTarget): SandboxPolicy => {
    const policy = basePolicy();
    policy.filesystem = { ...policy.filesystem, writeRoots: [root] };
    return policy;
  };
  const refusal = (policy: SandboxPolicy) => backend().prepareLaunch({ argv: ["true"], cwd: dir, env: {}, policy }).catch((e: unknown) => e);

  test("a single-file approval that names a directory or symlink is refused, not widened", async () => {
    mkdirSync(join(dir, "folder"));
    writeFileSync(join(dir, "file"), "x");
    symlinkSync(join(dir, "file"), join(dir, "link"));
    for (const [path, word] of [[join(dir, "folder"), "directory"], [join(dir, "link"), "symlink"]] as const) {
      const error = await refusal(withRoot({ path, kind: "file", origin: "grant" }));
      expect(error).toBeInstanceOf(SandboxLaunchRefusedError);
      expect((error as SandboxLaunchRefusedError).kind).toBe("not_authorizable");
      expect((error as Error).message).toContain(word);
    }
    expect(await refusal(withRoot({ path: join(dir, "file"), kind: "tree", origin: "grant" }))).toBeInstanceOf(SandboxLaunchRefusedError);
  });

  test("a replaced object no longer matches its approval identity", async () => {
    const path = join(dir, "approved.txt");
    writeFileSync(path, "v1");
    const identity = await objectIdentity(path);
    const ok = await backend().prepareLaunch({ argv: ["true"], cwd: dir, env: {}, policy: withRoot({ path, kind: "file", origin: "grant", identity }) });
    await ok.cleanup();
    rmSync(path);
    writeFileSync(join(dir, "keep-inode-busy"), "x");
    writeFileSync(path, "v2");
    const error = await refusal(withRoot({ path, kind: "file", origin: "grant", identity }));
    expect((error as SandboxLaunchRefusedError).kind).toBe("not_authorizable");
    // A pending approval stops matching once something appears at the path.
    const pending = await objectIdentity(join(dir, "later.txt"));
    writeFileSync(join(dir, "later.txt"), "planted");
    expect(((await refusal(withRoot({ path: join(dir, "later.txt"), kind: "file", origin: "grant", identity: pending }))) as SandboxLaunchRefusedError).kind).toBe("not_authorizable");
  });
});

describe("Linux backend without a usable Linux host", () => {
  test("is unavailable on other platforms and never falls back", async () => {
    const backend = createLinuxBwrapBackend({ platform: "darwin" });
    const capabilities = await backend.probe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.backend).toBe("linux-bwrap");
    expect(capabilities.disabledReason).toContain("only runs on Linux");
    await expect(backend.prepareLaunch({ argv: ["true"], cwd: "/", env: {}, policy: basePolicy() })).rejects.toBeInstanceOf(LinuxSandboxRefusal);
  });

  test("rejects WSL1", async () => {
    const backend = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 4.4.0-19041-Microsoft", helperPath: "/bin/sh" });
    const capabilities = await backend.probe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toContain("WSL1");
  });

  test("prepareLaunch builds the helper command line and cleans its policy file", async () => {
    const backend = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: "/bin/sh", killGraceMs: 250 });
    const refused = basePolicy();
    refused.network = { loopback: [], unixSockets: [], lan: [{ address: "10.0.0.5", protocol: "tcp", port: 80, operation: "connect" }] };
    const refusal = await backend.prepareLaunch({ argv: ["true"], cwd: "/", env: {}, policy: refused }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(LinuxSandboxRefusal);
    expect((refusal as LinuxSandboxRefusal).kind).toBe("unsupported_target");

    const launch = await backend.prepareLaunch({ argv: ["bash", "-lc", "echo hi"], cwd: "/work/repo", env: { A: "1" }, policy: basePolicy() });
    expect(launch.backend).toBe("linux-bwrap");
    expect(launch.executable).toBe("/bin/sh");
    expect(launch.args.slice(0, 2)).toEqual(["run", "--policy-file"]);
    const policyFile = launch.args[2]!;
    expect(JSON.parse(readFileSync(policyFile, "utf8"))).toEqual(basePolicy());
    expect(launch.args).toContain("--kill-grace-ms");
    expect(launch.args.slice(launch.args.indexOf("--") + 1)).toEqual(["bash", "-lc", "echo hi"]);
    // The command env is data for the helper; the helper itself starts with a fixed env.
    expect(launch.env).toEqual(LINUX_HELPER_ENV);
    const envFile = launch.args[launch.args.indexOf("--env-file") + 1]!;
    expect(JSON.parse(readFileSync(envFile, "utf8"))).toEqual({ A: "1" });
    await launch.cleanup();
    await launch.cleanup();
    expect(existsSync(policyFile)).toBe(false);
    expect(existsSync(envFile)).toBe(false);
  });

  test("model-controlled loader variables never reach the helper process", async () => {
    const backend = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: "/bin/sh" });
    const commandEnv = { PATH: "/usr/bin:/bin", LD_PRELOAD: "/work/repo/evil.so", LD_LIBRARY_PATH: "/work/repo", GCONV_PATH: "/work/repo" };
    const launch = await backend.prepareLaunch({ argv: ["true"], cwd: "/work/repo", env: commandEnv, policy: basePolicy() });
    try {
      expect(Object.keys(launch.env).sort()).toEqual(["LC_ALL", "PATH"]);
      expect(launch.env.PATH).toBe("/usr/bin:/bin");
      expect(JSON.parse(readFileSync(launch.args[launch.args.indexOf("--env-file") + 1]!, "utf8"))).toEqual(commandEnv);
    } finally {
      await launch.cleanup();
    }
  });

  test("refusals are the shared contract error the Bash runner understands", async () => {
    const backend = createLinuxBwrapBackend({ platform: "darwin" });
    const error = await backend.prepareLaunch({ argv: ["true"], cwd: "/", env: {}, policy: basePolicy() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxLaunchRefusedError);
    expect((error as SandboxLaunchRefusedError).kind).toBe("backend_unavailable");
  });

  test("an aborted request does not prepare anything", async () => {
    const backend = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: "/bin/sh" });
    const controller = new AbortController();
    controller.abort();
    await expect(backend.prepareLaunch({ argv: ["true"], cwd: "/", env: {}, policy: basePolicy(), signal: controller.signal })).rejects.toThrow("aborted");
  });
});
