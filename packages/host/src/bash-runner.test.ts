import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMacOsSeatbeltBackend, ExecutionPermitIssuer, observeProcessGuardianLifecycle,
  type BashRunRequest, type BashRunResult, type BashRunner, type PermissionTargets, type SandboxBackend,
} from "@chili/tools";
import type { ProcessLeaseSummary } from "@chili/protocol";
import { createHostBashRunner, createSandboxedHelperLauncher, sandboxCommandEnv } from "./bash-runner.js";
import { ProcessLeaseRecords } from "./process-leases.js";
import { chiliStatePaths } from "./sandbox-policy.js";
import { fakeSandboxBackend, issueTestPermit, type TestPermitOptions } from "./permission-testing.js";

const macOsTest = process.platform === "darwin" ? test : test.skip;
// Launch preparation canonicalizes the workspace, so the fake-backend tests use a real directory.
const repo = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-repo-")));
await mkdir(join(repo, "sub"));
afterAll(() => rm(repo, { recursive: true, force: true }));

function fixture(options: { backend?: SandboxBackend | undefined; launcher?: BashRunner; settings?: Parameters<typeof createHostBashRunner>[0]["settings"] } = {}) {
  const permits = new ExecutionPermitIssuer();
  const runner = createHostBashRunner({
    permits,
    ...("backend" in options ? (options.backend ? { backend: options.backend } : {}) : { backend: createMacOsSeatbeltBackend() }),
    ...(options.launcher ? { launcher: options.launcher } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
  });
  const run = (workspace: string, command: string, permit: Partial<TestPermitOptions> = {}, extra: Partial<BashRunRequest> = {}) => runner.run({
    ...request(workspace, command),
    permit: issueTestPermit(permits, { command, cwd: workspace, ...permit, ...(extra.env ? { env: extra.env } : {}) }),
    ...extra,
  });
  return { permits, runner, run };
}

test("helper environments unset variables with undefined instead of passing undefined to the backend", () => {
  const env = sandboxCommandEnv({ GIT_PAGER: "cat", GIT_DIR: undefined, GIT_TERMINAL_PROMPT: undefined });
  expect(env.GIT_PAGER).toBe("cat");
  expect("GIT_DIR" in env).toBe(false);
  expect("GIT_TERMINAL_PROMPT" in env).toBe(false);
  expect(Object.values(env).every((value) => typeof value === "string")).toBe(true);
});

test("Bash runs only with a genuine Host permit for exactly this launch, consumed once", async () => {
  let launches = 0;
  const launcher: BashRunner = { async run(input) { launches++; await input.assertCurrentAuthorization?.(); return ok(input); } };
  const { permits, runner } = fixture({ backend: fakeSandboxBackend(), launcher });
  await expect(runner.run(request(repo, "printf ok"))).rejects.toThrow("requires a Host execution permit");
  await expect(runner.run({ ...request(repo, "printf ok"), permit: { permitId: "permit_forged", summary: "forged" } }))
    .rejects.toThrow("not issued by this Host");
  const other = new ExecutionPermitIssuer();
  await expect(runner.run({ ...request(repo, "printf ok"), permit: issueTestPermit(other, { command: "printf ok", cwd: repo }) }))
    .rejects.toThrow("not issued by this Host");
  const permit = issueTestPermit(permits, { command: "printf ok", cwd: repo });
  for (const mismatch of [{ command: "printf ok " }, { cwd: join(repo, "sub") }, { background: true }, { env: { A: "1" } }]) {
    await expect(runner.run({ ...request(repo, "printf ok"), ...mismatch, permit })).rejects.toThrow("does not match the approved");
  }
  expect((await runner.run({ ...request(repo, "printf ok"), permit })).exitCode).toBe(0);
  await expect(runner.run({ ...request(repo, "printf ok"), permit })).rejects.toThrow("already been used");
  expect(launches).toBe(1);
});

test("the restricted modes never fall back to an unsandboxed process", async () => {
  let launches = 0;
  const launcher: BashRunner = { async run(input) { launches++; return ok(input); } };
  const unavailable = fakeSandboxBackend({ ...(await fakeSandboxBackend().probe()), available: false, disabledReason: "probe failed" });
  for (const backend of [undefined, unavailable]) {
    const { run } = fixture({ backend, launcher });
    for (const profile of ["request-approval", "auto-review"] as const) {
      await expect(run(repo, "printf ok", { profile })).rejects.toThrow(/Bash is unavailable.*Full Access/);
    }
  }
  expect(launches).toBe(0);
  // Full Access is the only host path, and it still requires the permit.
  const { run } = fixture({ backend: undefined, launcher });
  expect((await run(repo, "printf ok", { profile: "full-access" })).exitCode).toBe(0);
  expect(launches).toBe(1);
});

test("Full Access refuses general Bash for narrowly delegated Agents and explicit file denies", async () => {
  let launches = 0;
  const launcher: BashRunner = { async run(input) { launches++; return ok(input); } };
  const { run } = fixture({ backend: undefined, launcher });
  for (const delegation of [{ writeScope: ["src"] }, { read: [] }, { network: ["loopback"] }, { extraWrite: [] }]) {
    await expect(run(repo, "true", { profile: "full-access", delegation })).rejects.toThrow("delegated read, write or network limits");
  }
  await expect(run(repo, "true", { profile: "full-access" }, { executionPolicy: { writeScope: ["src"], executeScope: ["*"] } })).rejects.toThrow("delegated read, write or network limits");
  await expect(run(repo, "true", { profile: "full-access" }, { resourceDenials: { readPaths: [join(repo, "secret")], writePaths: [] } })).rejects.toThrow("explicit file denies");
  expect(launches).toBe(0);
});

test("settings changed after approval and replaced write targets invalidate the permit before spawn", async () => {
  let revision = 0;
  let launches = 0;
  const launcher: BashRunner = { async run(input) { launches++; return ok(input); } };
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-recheck-")));
  try {
    const { run } = fixture({ backend: fakeSandboxBackend(), launcher, settings: async () => ({ profile: "request-approval", revision }) });
    revision = 1;
    await expect(run(root, "true", {}, { sessionId: "session_test" as never })).rejects.toThrow("settings changed after approval");
    revision = 0;
    await mkdir(join(root, "real"));
    const approved: PermissionTargets = { network: [], write: [{ path: join(root, "target"), kind: "tree" }] };
    const runner = fixture({ backend: fakeSandboxBackend(), launcher });
    const permitted = runner.run(root, "true", { approved });
    await symlink(join(root, "real"), join(root, "target"));
    await expect(permitted).rejects.toThrow("changed after approval");
    expect(launches).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

macOsTest("default sandbox: whole-disk reads, workspace and Git working-data writes, protected metadata, offline", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-sandbox-")));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("reached") });
  try {
    const workspace = join(root, "workspace");
    await mkdir(join(workspace, ".chili"), { recursive: true });
    await writeFile(join(root, "credentials"), "FAKE_CREDENTIAL");
    git(workspace, ["init", "-q", "-b", "main"]);
    git(workspace, ["config", "user.name", "Sandbox"]);
    git(workspace, ["config", "user.email", "sandbox@example.invalid"]);
    git(workspace, ["config", "commit.gpgSign", "false"]);
    const { run } = fixture();
    expect((await run(workspace, `cat '${join(root, "credentials")}'`)).stdout).toBe("FAKE_CREDENTIAL");
    expect((await run(workspace, "printf work > file.txt && printf tmp > \"$TMPDIR/scratch\" && cat \"$TMPDIR/scratch\"")).stdout).toBe("tmp");
    expect(await readFile(join(workspace, "file.txt"), "utf8")).toBe("work");
    const commit = await run(workspace, "git add file.txt && git commit -q -m sandboxed && git stash list && git branch topic && git checkout -q topic");
    expect(commit.exitCode).toBe(0);
    expect(git(workspace, ["log", "--oneline", "-1"])).toContain("sandboxed");
    for (const command of [
      `printf x > '${join(root, "outside.txt")}'`,
      "git config user.name Intruder",
      "printf hook > .git/hooks/pre-commit",
      "printf x > .git/config.lock",
      "mv .git moved-git",
      "printf x > .chili/state",
      "mkdir -p .agents && printf x > .agents/skill",
      "mkdir -p .codex && printf x > .codex/config",
    ]) {
      const result = await run(workspace, command);
      expect({ command, exitCode: result.exitCode }).not.toEqual({ command, exitCode: 0 });
    }
    expect(git(workspace, ["config", "user.name"]).trim()).toBe("Sandbox");
    await expect(stat(join(root, "outside.txt"))).rejects.toThrow();
    await expect(stat(join(workspace, ".git", "hooks", "pre-commit"))).rejects.toThrow();
    await expect(stat(join(workspace, ".agents", "skill"))).rejects.toThrow();
    const offline = await run(workspace, `/usr/bin/curl -sS --max-time 3 http://127.0.0.1:${server.port}/`);
    expect(offline.exitCode).not.toBe(0);
    expect(offline.denial).toMatchObject({ kind: "suspected_sandbox" });
    expect(offline.denial?.hint).toContain(`port:${server.port}`);
    expect(offline.sandbox).toBe("macos-seatbelt");
  } finally { server.stop(true); await rm(root, { recursive: true, force: true }); }
});

macOsTest("approved increments open exactly one loopback port, one Unix socket and one write path", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-grants-")));
  let hits = 0;
  let siblingHits = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { hits++; return new Response("reached"); } });
  const sibling = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { siblingHits++; return new Response("sibling"); } });
  const socket = join(root, "approved.sock");
  const otherSocket = join(root, "other.sock");
  let socketConnections = 0;
  let otherConnections = 0;
  const listeners = [
    Bun.listen({ unix: socket, socket: { open(s) { socketConnections++; s.end(); }, data() {} } }),
    Bun.listen({ unix: otherSocket, socket: { open(s) { otherConnections++; s.end(); }, data() {} } }),
  ];
  try {
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    await mkdir(join(root, "extra"));
    const approved: PermissionTargets = {
      network: [{ kind: "loopback", protocol: "tcp", port: server.port!, operation: "connect" }, { kind: "unix_socket", path: socket }],
      write: [{ path: join(root, "extra", "allowed.txt"), kind: "file" }],
    };
    const { run } = fixture();
    const curl = (port: number) => `/usr/bin/curl -sS --max-time 3 http://127.0.0.1:${port}/`;
    const result = await run(workspace, [
      `${curl(server.port!)} && ${curl(server.port!)}`,
      `(${curl(sibling.port!)} || true)`,
      `/usr/bin/nc -U '${socket}' </dev/null`,
      `(/usr/bin/nc -U '${otherSocket}' </dev/null || true)`,
      `printf ok > '${join(root, "extra", "allowed.txt")}'`,
      `(printf no > '${join(root, "extra", "neighbour.txt")}' || true)`,
    ].join("; "), { approved });
    expect(result.exitCode).toBe(0);
    expect(hits).toBe(2);
    expect(siblingHits).toBe(0);
    expect(socketConnections).toBe(1);
    expect(otherConnections).toBe(0);
    expect(await readFile(join(root, "extra", "allowed.txt"), "utf8")).toBe("ok");
    await expect(stat(join(root, "extra", "neighbour.txt"))).rejects.toThrow();
    expect(result.grants?.map((grant) => grant.label).join("\n")).toContain(`localhost:${server.port}/TCP`);
  } finally {
    server.stop(true); sibling.stop(true);
    for (const listener of listeners) listener.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

macOsTest("a tree grant covering CHILI_HOME and the workspace's agent metadata never opens them: the protections are the final veto (4th review §4, §5)", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-state-")));
  try {
    const workspace = join(root, "workspace");
    const chiliHome = join(root, "chili-home");
    await mkdir(join(workspace, ".agents"), { recursive: true });
    await mkdir(join(chiliHome, "memory"), { recursive: true });
    await mkdir(join(root, "other", ".codex"), { recursive: true });
    await writeFile(join(chiliHome, "config.toml"), "original\n");
    const permits = new ExecutionPermitIssuer();
    const runner = createHostBashRunner({ permits, backend: createMacOsSeatbeltBackend(), hostState: () => chiliStatePaths(chiliHome), chiliHome });
    // A tree grant over the workspace's parent (covering CHILI_HOME and the workspace metadata), and one over
    // another directory with its own `.codex`.
    const approved: PermissionTargets = { network: [], write: [{ path: root, kind: "tree" }, { path: join(root, "other"), kind: "tree" }] };
    const attempts = ["chili.sqlite-wal", "mcp.json", "mcp.json.lock", "review-settings.json.coord.sqlite", "auth.json.tmp", "run/leases/x.json", "bin/helper"]
      .map((name) => join(chiliHome, name)).concat(join(workspace, ".agents", "x"), join(workspace, ".chili", "x"));
    const command = [...attempts.map((path) => `(mkdir -p '${join(path, "..")}' 2>/dev/null; printf forged > '${path}') 2>/dev/null`),
      `(printf forged > '${join(chiliHome, "config.toml")}') 2>/dev/null`, `(mv '${join(chiliHome, "config.toml")}' '${join(root, "moved")}') 2>/dev/null`,
      `printf ok > '${join(chiliHome, "memory", "notes.md")}'`, `printf ok > '${join(root, "other", "plain.txt")}'`,
      // Outside the workspace `.codex` and `.agents` are ordinary files under the grant (~/.codex, ~/.agents/skills).
      `printf ok > '${join(root, "other", ".codex", "config.toml")}'`, `mkdir -p '${join(root, ".agents", "skills")}' && printf ok > '${join(root, ".agents", "skills", "x.md")}'`].join("; ");
    const result = await runner.run({ ...request(workspace, command), permit: issueTestPermit(permits, { command, cwd: workspace, approved }) });
    expect(result.exitCode).toBe(0);
    for (const path of attempts) await expect(readFile(path, "utf8")).rejects.toThrow();
    expect(await readFile(join(chiliHome, "config.toml"), "utf8")).toBe("original\n");
    // Memory and ordinary paths under the same grant stay writable.
    expect(await readFile(join(chiliHome, "memory", "notes.md"), "utf8")).toBe("ok");
    expect(await readFile(join(root, "other", "plain.txt"), "utf8")).toBe("ok");
    expect(await readFile(join(root, "other", ".codex", "config.toml"), "utf8")).toBe("ok");
    expect(await readFile(join(root, ".agents", "skills", "x.md"), "utf8")).toBe("ok");
  } finally { await rm(root, { recursive: true, force: true }); }
});

macOsTest("a CHILI_HOME inside the workspace is read-only as a whole except memory/: links, later temp files, nested metadata stays ordinary (round 5 §5, §6)", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-home-in-ws-")));
  try {
    const workspace = join(root, "workspace");
    const chiliHome = join(workspace, "profile");
    await mkdir(join(chiliHome, "memory"), { recursive: true });
    await mkdir(join(workspace, "packages", "app", ".codex"), { recursive: true });
    await writeFile(join(root, "real-config.toml"), "original\n");
    await symlink(join(root, "real-config.toml"), join(chiliHome, "config.toml"));
    const permits = new ExecutionPermitIssuer();
    const runner = createHostBashRunner({ permits, backend: createMacOsSeatbeltBackend(), chiliHome });
    // A random settings temp name Chili may create after the launch, a name no list knows, a lock database.
    const created = [`review-settings.json.${crypto.randomUUID()}.tmp`, "brand-new.json", "mcp.json.coord.sqlite"].map((name) => join(chiliHome, name));
    const command = [
      ...created.map((path) => `(printf forged > '${path}') 2>/dev/null`),
      // Replace the link itself, and write through it (the target lies outside CHILI_HOME but inside the grant).
      `(rm -f '${join(chiliHome, "config.toml")}' && ln -s /tmp/elsewhere '${join(chiliHome, "config.toml")}') 2>/dev/null`,
      `(printf forged > '${join(chiliHome, "config.toml")}') 2>/dev/null`,
      `printf ok > '${join(chiliHome, "memory", "notes.md")}'`,
      // A nested same-named directory is ordinary workspace content.
      `printf ok > '${join(workspace, "packages", "app", ".codex", "config.toml")}'`,
    ].join("; ");
    const approved: PermissionTargets = { network: [], write: [{ path: join(root, "real-config.toml"), kind: "file" }] };
    const result = await runner.run({ ...request(workspace, command), permit: issueTestPermit(permits, { command, cwd: workspace, approved }) });
    expect(result.exitCode).toBe(0);
    for (const path of created) await expect(readFile(path, "utf8")).rejects.toThrow();
    expect((await lstat(join(chiliHome, "config.toml"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(chiliHome, "config.toml"), "utf8")).toBe("original\n");
    expect(await readFile(join(chiliHome, "memory", "notes.md"), "utf8")).toBe("ok");
    expect(await readFile(join(workspace, "packages", "app", ".codex", "config.toml"), "utf8")).toBe("ok");
  } finally { await rm(root, { recursive: true, force: true }); }
});

macOsTest("explicit read denies dominate the sandbox, including aliases and parent renames", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-deny-")));
  try {
    await mkdir(join(workspace, "private"));
    const secret = join(workspace, "private", "secret");
    await writeFile(secret, "PRIVATE_RESOURCE_CONTENT");
    await symlink("private/secret", join(workspace, "read-alias"));
    const { run } = fixture();
    const denials = { readPaths: [secret], writePaths: [] };
    for (const command of [
      "cat private/secret", "cat read-alias",
      "mv private/secret exposed && cat exposed",
      "mv private exposed && cat exposed/secret",
      "ln private/secret exposed && cat exposed",
    ]) {
      const result = await run(workspace, command, {}, { resourceDenials: denials });
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).not.toContain("PRIVATE_RESOURCE_CONTENT");
      expect(await readFile(secret, "utf8")).toBe("PRIVATE_RESOURCE_CONTENT");
    }
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

macOsTest("revocation observed after guardian registration prevents the effect and leaves the permit unused", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-late-auth-")));
  let denied = false;
  const unsubscribe = observeProcessGuardianLifecycle((event) => {
    if (event.type === "started" && event.cwd === workspace) denied = true;
  });
  try {
    for (const profile of ["request-approval", "full-access"] as const) {
      denied = false;
      const { permits, runner } = fixture();
      const permit = issueTestPermit(permits, { command: "printf unsafe > effect", cwd: workspace, profile });
      await expect(runner.run({
        ...request(workspace, "printf unsafe > effect"), permit,
        assertCurrentAuthorization: async () => { if (denied) throw new Error("command permission was revoked"); },
      })).rejects.toThrow("command permission was revoked");
      expect(permits.isConsumed(permit)).toBe(false);
      await expect(readFile(join(workspace, "effect"))).rejects.toThrow();
    }
  } finally { unsubscribe(); await rm(workspace, { recursive: true, force: true }); }
});

function request(cwd: string, command: string): BashRunRequest {
  return {
    command, cwd, workspaceRoot: cwd, timeoutMs: 10_000, maxOutputBytes: 16_384,
    sandboxPermissions: "use_default", signal: new AbortController().signal, onOutput: undefined,
  };
}

function ok(request: BashRunRequest): BashRunResult {
  return { exitCode: 0, signal: null, stdout: "ok", stderr: "", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 2,
    stderrBytes: 0, outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

macOsTest("sandboxed commands get the small inherited environment and never Host credentials", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-env-")));
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-fake-test-value-0000";
  try {
    const { run } = fixture();
    const result = await run(workspace, 'printf "%s|%s|%s" "$HOME" "${OPENAI_API_KEY:-unset}" "$EXTRA"', {}, { env: { EXTRA: "override" } });
    expect(result.stdout).toBe(`${process.env.HOME}|unset|override`);
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous;
    await rm(workspace, { recursive: true, force: true });
  }
});

macOsTest("fixed helpers run offline in the sandbox; search helpers cannot write", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-helper-")));
  try {
    await writeFile(join(workspace, "a.txt"), "needle\n");
    const permits = new ExecutionPermitIssuer();
    const grant = permits.inspect(issueTestPermit(permits, { command: "unused", cwd: workspace }));
    const launch = createSandboxedHelperLauncher({ backend: createMacOsSeatbeltBackend(), grant });
    const options = { cwd: workspace, timeoutMs: 10_000, maxOutputBytes: 16_384 };
    const search = await launch({ purpose: "rg-search", command: "git", args: ["grep", "--no-index", "-n", "needle", "a.txt"], options });
    expect(search.stdout).toContain("needle");
    const write = await launch({ purpose: "rg-files", command: "git", args: ["init", "-q", "scratch"], options });
    expect(write.exitCode).not.toBe(0);
    await expect(stat(join(workspace, "scratch"))).rejects.toThrow();
    const git = await launch({ purpose: "git", command: "git", args: ["init", "-q", "repo"], options });
    expect(git.exitCode).toBe(0);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("approved writes follow the object: a replaced file or recreated parent invalidates the permit before spawn", async () => {
  const { objectIdentity } = await import("@chili/tools");
  const { rename } = await import("node:fs/promises");
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-runner-identity-")));
  let launches = 0;
  const launcher: BashRunner = { async run(input) { launches++; return ok(input); } };
  try {
    const file = join(root, "approved.txt");
    await writeFile(file, "original");
    await mkdir(join(root, "parent"));
    const pending = join(root, "parent", "new.txt");
    for (const [path, replace] of [
      [file, async () => { await writeFile(join(root, "impostor"), "other"); await rename(join(root, "impostor"), file); }],
      [pending, async () => { await rm(join(root, "parent"), { recursive: true }); await mkdir(join(root, "parent")); }],
    ] as const) {
      const approved: PermissionTargets = { network: [], write: [{ path, kind: "file", identity: await objectIdentity(path) }] };
      const { run } = fixture({ backend: fakeSandboxBackend(), launcher });
      await replace();
      await expect(run(root, "true", { approved })).rejects.toThrow("replaced after approval");
    }
    expect(launches).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("internet and LAN increments open one egress lease per launch, route the env through it, and close it after the tree", async () => {
  const opened: Array<{ request: unknown; closed: boolean }> = [];
  const egress = { async openGrant(request: unknown) {
    const record = { request, closed: false };
    opened.push(record);
    const mode = (request as { mode?: string }).mode === "lan" ? "lan" as const : "internet" as const;
    return { port: 45_000 + opened.length, env: { HTTPS_PROXY: `http://127.0.0.1:${45_000 + opened.length}` }, grants: [{ kind: mode, label: "via proxy" }],
      async close() { record.closed = true; } };
  } };
  const launches: Array<{ env: Readonly<Record<string, string>>; egressProxy: unknown; lan: unknown }> = [];
  const backend = fakeSandboxBackend();
  const prepare = backend.prepareLaunch.bind(backend);
  backend.prepareLaunch = async (request) => { launches.push({ env: request.env, egressProxy: request.policy.network.egressProxy, lan: request.policy.network.lan }); return prepare(request); };
  let closedDuringRun: boolean | undefined;
  const launcher: BashRunner = { async run(input) { closedDuringRun = opened.at(-1)?.closed; return ok(input); } };
  const permits = new ExecutionPermitIssuer();
  const runner = createHostBashRunner({ permits, backend, launcher, egress });
  const run = (approved: PermissionTargets, env?: Record<string, string>) => runner.run({ ...request(repo, "fetch"), ...(env ? { env } : {}),
    permit: issueTestPermit(permits, { command: "fetch", cwd: repo, approved, ...(env ? { env } : {}) }) });
  await run({ network: [{ kind: "internet", purpose: "registry" }, { kind: "lan", address: "192.168.1.5", protocol: "tcp", port: 8080, operation: "connect" },
    { kind: "loopback", protocol: "tcp", port: 3000, operation: "connect" }], write: [] });
  expect(opened[0]!.request).toMatchObject({ mode: "internet", lanTargets: [{ address: "192.168.1.5", port: 8080 }], noProxy: ["localhost:3000", "127.0.0.1:3000"] });
  expect(launches[0]).toMatchObject({ env: { HTTPS_PROXY: "http://127.0.0.1:45001" }, egressProxy: { port: 45_001 }, lan: [] });
  expect(closedDuringRun).toBe(false);
  expect(opened[0]!.closed).toBe(true);
  const lanOnly = await run({ network: [{ kind: "lan", address: "10.0.0.9", protocol: "tcp", port: 22, operation: "connect" }], write: [] });
  expect(opened[1]!.request).toMatchObject({ mode: "lan", targets: [{ address: "10.0.0.9", port: 22 }] });
  // The sandbox learns the lease's mode and LAN targets; nothing calls a LAN-only lease public internet.
  expect(launches[1]!.egressProxy).toMatchObject({ mode: "lan", lanTargets: ["10.0.0.9:22"] });
  expect((lanOnly.grants ?? []).some((grant) => grant.kind === "internet")).toBe(false);
  // No grant: no lease, and an inherited or overridden proxy setting never provides an exit.
  await run({ network: [], write: [] }, { HTTPS_PROXY: "http://127.0.0.1:9", MODE: "ci" });
  expect(opened).toHaveLength(2);
  expect(launches[2]!.env).not.toHaveProperty("HTTPS_PROXY");
  expect(launches[2]!.env).toMatchObject({ MODE: "ci" });
});

test("a background launch reports its lease before spawn and reclaims in order: freeze, tree, forwarding, ACL, record", async () => {
  const order: string[] = [];
  const egress = { async openGrant() {
    return { port: 45_100, env: { HTTPS_PROXY: "http://127.0.0.1:45100" }, grants: [{ kind: "internet" as const, label: "via proxy" }],
      freeze() { order.push("freeze new connections"); }, async close() { order.push("close forwarding"); } };
  } };
  const backend = fakeSandboxBackend();
  const prepare = backend.prepareLaunch.bind(backend);
  let privateTmp: string | undefined;
  backend.prepareLaunch = async (launch) => {
    privateTmp = launch.policy.filesystem.privateTmp;
    const prepared = await prepare(launch);
    return { ...prepared, cleanup: async () => { order.push("release ACL"); await prepared.cleanup(); } };
  };
  const started = Promise.withResolvers<void>();
  const launcher: BashRunner = { async run(input) {
    started.resolve();
    await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
    order.push("tree ended");
    return { ...ok(input), aborted: true };
  } };
  const leaseDir = await mkdtemp(join(tmpdir(), "chili-leases-"));
  const leases = new ProcessLeaseRecords(leaseDir);
  const permits = new ExecutionPermitIssuer();
  const runner = createHostBashRunner({ permits, backend, launcher, egress, leases });
  const reported: ProcessLeaseSummary[] = [];
  const controller = new AbortController();
  try {
    const approved: PermissionTargets = { network: [{ kind: "internet", purpose: "registry" },
      { kind: "loopback", protocol: "tcp", port: 3000, operation: "connect" }], write: [] };
    const run = runner.run({ ...request(repo, "npm run dev"), background: true, signal: controller.signal,
      onLease: (lease) => { reported.push(lease); order.push("lease reported"); },
      permit: issueTestPermit(permits, { command: "npm run dev", cwd: repo, background: true, approved, source: "user", humanScope: "once" }) });
    await started.promise;
    expect(reported).toEqual([expect.objectContaining({ profile: "request-approval", source: "user", scope: "once", backend: "macos-seatbelt",
      grants: ["可访问公网（经代理）", "可连接 localhost:3000"], label: "本次 · 可访问公网（经代理） · 可连接 localhost:3000" })]);
    expect(leases.active().map((record) => record.leaseId)).toEqual([reported[0]!.leaseId]);
    controller.abort(new Error("Process stopped"));
    await run;
    expect(order).toEqual(["lease reported", "freeze new connections", "tree ended", "close forwarding", "release ACL"]);
    expect(leases.active()).toEqual([]);
    expect(privateTmp).toContain("chili-sandbox-");
    expect(await stat(privateTmp!).catch(() => undefined)).toBeUndefined();
  } finally { await rm(leaseDir, { recursive: true, force: true }); }
});

test("after a crash, a restarted Host deletes only the private temp directories its records exactly identify", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-orphans-")));
  try {
    const directory = join(root, "leases");
    const temps = join(root, "temps");
    await mkdir(directory);
    await mkdir(temps);
    const exited = Bun.spawn(["true"]);
    await exited.exited;
    const identity = async (path: string) => { const info = await stat(path); return { dev: info.dev, ino: info.ino }; };
    const record = async (hostPid: number, leaseId: string, privateTmp: string, privateTmpIdentity: unknown, fileLease = leaseId) =>
      writeFile(join(directory, `${hostPid}-${fileLease}.json`), JSON.stringify({ leaseId, hostPid, rootSessionId: "session_root",
        actorSessionId: "session_root", privateTmp, privateTmpIdentity, startedAt: 1 }));
    const own = join(temps, "chili-sandbox-AbC123");
    await mkdir(own);
    await writeFile(join(own, "scratch"), "left behind");
    await record(exited.pid, "lease_own", own, await identity(own));
    // Same name and place, but a different object than the one the Host created.
    const replaced = join(temps, "chili-sandbox-Rep001");
    await mkdir(replaced);
    await record(exited.pid, "lease_replaced", replaced, { dev: 1, ino: 2 });
    // A symlink planted under the expected name is never followed.
    const victim = join(root, "victim");
    await mkdir(victim);
    await writeFile(join(victim, "keep"), "x");
    const planted = join(temps, "chili-sandbox-Sym001");
    await symlink(victim, planted);
    await record(exited.pid, "lease_symlink", planted, await identity(victim));
    // Outside the Host's temp root, even with a matching identity.
    const outside = join(root, "chili-sandbox-Out001");
    await mkdir(outside);
    await record(exited.pid, "lease_outside", outside, await identity(outside));
    // File name and content disagree: ignored entirely.
    const mismatched = join(temps, "chili-sandbox-Mis001");
    await mkdir(mismatched);
    await record(exited.pid, "lease_claimed", mismatched, await identity(mismatched), "lease_other");
    // A live Host's (this process's) lease is never touched.
    const live = join(temps, "chili-sandbox-Liv001");
    await mkdir(live);
    await record(process.pid, "lease_live", live, await identity(live));

    const leases = new ProcessLeaseRecords(directory, { tempRoots: [temps] });
    const reclaimed = await leases.reclaimOrphans();
    expect(reclaimed.map((item) => item.leaseId).sort()).toEqual(["lease_outside", "lease_own", "lease_replaced", "lease_symlink"]);
    expect(await stat(own).catch(() => undefined)).toBeUndefined();
    for (const kept of [replaced, outside, mismatched, live, join(victim, "keep")]) expect(await stat(kept).catch(() => undefined)).toBeDefined();
    expect(leases.active().map((item) => item.leaseId)).toEqual(["lease_live"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a background command whose granted object is replaced is stopped with its whole tree", async () => {
  const { ManagedProcessManager } = await import("@chili/tools");
  const output = { preview: "", truncated: false, truncatedBy: null, totalLines: 0, totalBytes: 0, previewLines: 0, previewBytes: 0 };
  const capture = { append() {}, finish: async () => output, snapshot: async () => output } as never;
  let violate: ((violation: { path: string; reason: string }) => void) | undefined;
  const base = fakeSandboxBackend();
  const backend: SandboxBackend = { ...base, prepareLaunch: async (launch) => ({ backend: "macos-seatbelt", executable: "/bin/sh",
    args: ["-c", "sleep 30 & wait"], env: { ...launch.env }, cwd: launch.cwd, grants: [], cleanup: async () => {},
    watchGrantedObjects: (onViolation) => { violate = onViolation; return () => undefined; } }) };
  const permits = new ExecutionPermitIssuer();
  const runner = createHostBashRunner({ permits, backend });
  const manager = new ManagedProcessManager();
  const owner = { sessionId: "session_test" as never, workspaceRoot: repo };
  const target = join(repo, "granted.txt");
  try {
    const processId = manager.start({ owner, runner, capture,
      request: { ...request(repo, "serve"), background: true, timeoutMs: 0,
        permit: issueTestPermit(permits, { command: "serve", cwd: repo, background: true, approved: { network: [], write: [{ path: target, kind: "file" }] } }) } });
    for (let attempt = 0; attempt < 200 && !violate; attempt++) await Bun.sleep(5);
    expect(violate).toBeFunction();
    violate!({ path: target, reason: "inode changed" });
    const settled = await manager.read(owner, processId, { waitMs: 5_000 });
    expect(settled.status).toBe("failed");
    expect(settled.error).toContain("an approved object was replaced (inode changed)");
  } finally { await manager.close(); }
});
