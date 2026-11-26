import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chiliHomeProtectedObjects, protectedStateRefusal } from "@chili/tools";
import { chiliStatePaths, compileMcpSandboxPolicy, compileSandboxPolicy, dangerousGitConfig, gitConfigChanges, gitConfigWriteTargets, mcpPermissionLimitsRefusal, protectedWriteTargetRefusal } from "./sandbox-policy.js";

async function repository() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-policy-")));
  const workspace = join(root, "ws");
  await mkdir(workspace);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace });
  return { root, workspace };
}

test("the compiled policy combines the workspace, verified Git working data, grants and protected objects", async () => {
  const { root, workspace } = await repository();
  try {
    const policy = await compileSandboxPolicy({
      workspaceRoot: workspace, privateTmp: join(root, "tmp"),
      approved: { network: [{ kind: "loopback", protocol: "tcp", port: 3000, operation: "connect" }, { kind: "unix_socket", path: "/tmp/agent.sock" }],
        write: [{ path: join(root, "extra.txt"), kind: "file" }] },
    });
    expect(policy.filesystem.writeRoots).toEqual(expect.arrayContaining([
      { path: workspace, kind: "tree", origin: "workspace" },
      expect.objectContaining({ origin: "git" }),
      { path: join(root, "extra.txt"), kind: "file", origin: "grant" },
    ]));
    const protectedPaths = policy.filesystem.protectedObjects.map((object) => object.path);
    expect(protectedPaths).toEqual(expect.arrayContaining([join(workspace, ".git", "config"), join(workspace, ".chili"), join(workspace, ".agents"), join(workspace, ".codex")]));
    expect(protectedPaths.some((path) => path.startsWith(join(workspace, ".git", "hooks")))).toBe(true);
    expect(policy.filesystem.protectedAncestors).toContain(workspace);
    expect(policy.network).toEqual({ loopback: [{ protocol: "tcp", port: 3000, operation: "connect" }], unixSockets: ["/tmp/agent.sock"], lan: [] });
    expect(policy.filesystem.privateTmp).toBe(join(root, "tmp"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("approving an exact Git control file opens it and its lock companion only, never explicit denies", async () => {
  const { root, workspace } = await repository();
  try {
    const config = join(workspace, ".git", "config");
    const policy = await compileSandboxPolicy({ workspaceRoot: workspace, approved: { network: [], write: [{ path: config, kind: "file" }] },
      resourceDenials: { readPaths: [], writePaths: [config] } });
    // An explicit deny of the same file is never lifted by an approval.
    expect(policy.filesystem.protectedObjects).toContainEqual(expect.objectContaining({ path: config, reason: "explicit-deny" }));
    const opened = await compileSandboxPolicy({ workspaceRoot: workspace, approved: { network: [], write: [{ path: config, kind: "file" }] } });
    const protectedPaths = opened.filesystem.protectedObjects.map((object) => object.path);
    expect(protectedPaths).not.toContain(config);
    expect(protectedPaths).not.toContain(`${config}.lock`);
    expect(opened.filesystem.writeRoots).toEqual(expect.arrayContaining([
      { path: config, kind: "file", origin: "grant" }, { path: `${config}.lock`, kind: "file", origin: "grant" }]));
    // Other control objects stay protected.
    expect(protectedPaths).toEqual(expect.arrayContaining([join(workspace, ".git", "config.worktree"), join(workspace, ".chili")]));
    expect(protectedPaths.some((path) => path.startsWith(join(workspace, ".git", "hooks")))).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Chili's own state stays protected inside a write root, even against an approval (round 6 §1, §2)", async () => {
  const { root, workspace } = await repository();
  try {
    const chiliHome = join(workspace, "chili-home");
    await mkdir(join(chiliHome, "run", "leases"), { recursive: true });
    await mkdir(join(chiliHome, "memory"), { recursive: true });
    const { writeFile, symlink } = await import("node:fs/promises");
    await writeFile(join(chiliHome, "auth.json"), "{}");
    await writeFile(join(root, "outside.toml"), "x");
    // Top-level links: one leading outside CHILI_HOME, one dangling, one into memory/.
    await symlink(join(root, "outside.toml"), join(chiliHome, "config.toml"));
    await symlink(join(root, "missing.json"), join(chiliHome, "mcp.json"));
    await symlink(join(chiliHome, "memory", "notes.md"), join(chiliHome, "review-settings.json"));
    const lease = join(chiliHome, "run", "leases", "1-lease_x.json");
    // The whole tree except memory/, wherever CHILI_HOME is; a link outside protects its target too.
    const objects = chiliHomeProtectedObjects(chiliHome);
    expect(objects).toEqual([
      { path: chiliHome, kind: "tree", reason: "agent-metadata", except: [join(chiliHome, "memory")] },
      { path: join(root, "outside.toml"), kind: "tree", reason: "agent-metadata" },
    ]);
    expect(chiliHomeProtectedObjects(chiliHome, { writeRoots: [] })).toEqual(objects);
    const policy = await compileSandboxPolicy({ workspaceRoot: workspace, chiliHome,
      approved: { network: [], write: [{ path: lease, kind: "file" }] } });
    expect(policy.filesystem.protectedObjects).toEqual(expect.arrayContaining(objects));
    // The approved lease file inside the tree is no write root at all (it could reopen the tree on Linux) ...
    expect(policy.filesystem.writeRoots.map((target) => target.path)).not.toContain(lease);
    // ... while memory/ is its own write root over the read-only tree.
    expect(policy.filesystem.writeRoots).toContainEqual({ path: join(chiliHome, "memory"), kind: "tree", origin: "workspace" });
    // The execution gate refuses such an explicit request before any card (round 6 §2).
    expect(await protectedWriteTargetRefusal(workspace, [{ path: lease, kind: "file" }], chiliHome)).toContain("no approval can open it");
    expect(await protectedWriteTargetRefusal(workspace, [{ path: join(chiliHome, "memory", "x.md"), kind: "file" }], chiliHome)).toBeUndefined();
    // Links: the dangling link and the link into memory/ are protected as paths by the tree; memory/ stays Memory.
    for (const path of [join(chiliHome, "mcp.json"), join(chiliHome, "review-settings.json")]) {
      expect(protectedStateRefusal(path, { chiliHome })).toContain("Chili's own state");
    }
    expect(protectedStateRefusal(join(chiliHome, "memory", "notes.md"), { chiliHome })).toBeUndefined();
    expect(protectedStateRefusal(join(root, "outside.toml"), { chiliHome })).toContain("Chili's own state");
    const mcp = await compileMcpSandboxPolicy({}, { network: [], write: [] }, workspace, new AbortController().signal, undefined, { chiliHome });
    expect(mcp.filesystem.protectedObjects).toEqual(expect.arrayContaining(objects));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("write roots inside protected objects are dropped, delegated ones too; explicit ones are not authorizable (round 6 §2)", async () => {
  const { root, workspace } = await repository();
  try {
    await mkdir(join(workspace, ".codex", "skills"), { recursive: true });
    await mkdir(join(workspace, ".git", "hooks"), { recursive: true });
    const policy = await compileSandboxPolicy({ workspaceRoot: workspace, approved: { network: [], write: [] },
      executionPolicy: { writeScope: [".codex/skills", "src"], executeScope: ["*"] } });
    expect(policy.filesystem.writeRoots.map((target) => target.path)).toEqual([join(workspace, "src")]);
    const hook = join(workspace, ".git", "hooks", "pre-commit");
    const approvedInside = await compileSandboxPolicy({ workspaceRoot: workspace, approved: { network: [], write: [{ path: hook, kind: "file" }] } });
    expect(approvedInside.filesystem.writeRoots.map((target) => target.path)).not.toContain(hook);
    expect(await protectedWriteTargetRefusal(workspace, [{ path: hook, kind: "file" }])).toContain("no approval can open it");
    expect(await protectedWriteTargetRefusal(workspace, [{ path: join(workspace, ".codex", "skills"), kind: "tree" }])).toContain("no approval can open it");
    // An exactly approved Git control object is itself no longer protected, and stays a write root.
    const config = join(workspace, ".git", "config");
    expect(await protectedWriteTargetRefusal(workspace, [{ path: config, kind: "file" }])).toBeUndefined();
    const exact = await compileSandboxPolicy({ workspaceRoot: workspace, approved: { network: [], write: [{ path: config, kind: "file" }] } });
    expect(exact.filesystem.writeRoots.map((target) => target.path)).toContain(config);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("no write approval lifts the workspace's agent metadata or Chili's state, also when a grant root covers them (4th review §4)", async () => {
  const { root, workspace } = await repository();
  try {
    const chiliHome = join(root, "chili-home");
    await mkdir(join(chiliHome, "memory"), { recursive: true });
    await mkdir(join(workspace, ".agents"), { recursive: true });
    const other = join(root, "other");
    await mkdir(join(other, ".codex"), { recursive: true });
    const state = chiliStatePaths(chiliHome);
    // An exact approval of `.agents` itself, a tree grant over the repository's parent (which covers the workspace
    // metadata and CHILI_HOME) and a tree grant over another directory with its own `.codex`.
    const policy = await compileSandboxPolicy({ workspaceRoot: workspace, chiliHome, approved: { network: [], write: [
      { path: join(workspace, ".agents"), kind: "tree" }, { path: root, kind: "tree" }, { path: other, kind: "tree" }] } });
    const protectedPaths = policy.filesystem.protectedObjects.map((object) => object.path);
    expect(protectedPaths).toEqual(expect.arrayContaining([join(workspace, ".agents"), join(workspace, ".chili"), join(workspace, ".codex"), chiliHome]));
    // The approved `.agents` itself is no write root (it lies inside a protected object).
    expect(policy.filesystem.writeRoots.map((target) => target.path)).not.toContain(join(workspace, ".agents"));
    // Memory, and same-named directories outside the workspace, are ordinary: the grant covers them.
    for (const path of [join(chiliHome, "memory"), join(other, ".codex"), join(other, ".chili"), join(root, ".agents")]) expect(protectedPaths).not.toContain(path);
    // MCP declarations: refused outright, whoever confirms them.
    for (const path of [join(workspace, ".agents"), join(chiliHome, "chili.sqlite")]) {
      await expect(compileMcpSandboxPolicy({}, { network: [], write: [{ path, kind: "file" }] }, workspace, new AbortController().signal, undefined,
        { hostState: state, chiliHome })).rejects.toThrow("no approval can open it");
    }
    expect(mcpPermissionLimitsRefusal({ network: [], write: [{ path: join(chiliHome, "memory", "notes.md"), kind: "file" }] }, { hostState: state, chiliHome })).toBeUndefined();
    expect(mcpPermissionLimitsRefusal({ network: [], write: [{ path: join(other, ".codex", "auth.json"), kind: "file" }] }, { hostState: state, chiliHome, workspace })).toBeUndefined();
    // A nested same-named directory is ordinary workspace content (round 5 §5).
    expect(mcpPermissionLimitsRefusal({ network: [], write: [{ path: join(workspace, "nested", ".codex", "config.toml"), kind: "file" }] }, { hostState: state, chiliHome, workspace })).toBeUndefined();
    expect(mcpPermissionLimitsRefusal({ network: [], write: [{ path: join(chiliHome, "chili.sqlite-wal"), kind: "file" }] }, { hostState: state, chiliHome }))
      .toContain("Chili's own state");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Git config writes are recognized and dangerous key changes are listed", async () => {
  const { root, workspace } = await repository();
  try {
    const config = join(workspace, ".git", "config");
    expect(await gitConfigWriteTargets(workspace, [{ path: config, kind: "file" }, { path: join(root, "other"), kind: "file" }])).toEqual([config]);
    const before = await dangerousGitConfig(workspace);
    const set = (key: string, value: string) => execFileSync("git", ["config", key, value], { cwd: workspace });
    set("user.name", "harmless");
    expect(gitConfigChanges(before, await dangerousGitConfig(workspace))).toEqual([]);
    set("core.hooksPath", "elsewhere");
    set("include.path", "../shared.gitconfig");
    set("filter.lfs.smudge", "run-me");
    expect(gitConfigChanges(before, await dangerousGitConfig(workspace))).toEqual(["core.hookspath", "filter.lfs.smudge", "include.path"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("approved write targets keep their object identity in the compiled policy", async () => {
  const { root, workspace } = await repository();
  try {
    const identity = { state: "pending" as const, parent: { path: root, dev: 1, ino: 2 }, remaining: ["new.txt"] };
    const policy = await compileSandboxPolicy({
      workspaceRoot: workspace,
      approved: { network: [], write: [{ path: join(root, "new.txt"), kind: "file", identity }] },
    });
    expect(policy.filesystem.writeRoots).toContainEqual({ path: join(root, "new.txt"), kind: "file", origin: "grant", identity });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("read-only, narrowly scoped and explicitly denied launches lose the shared write roots", async () => {
  const { root, workspace } = await repository();
  try {
    const empty = { network: [], write: [] };
    expect((await compileSandboxPolicy({ workspaceRoot: workspace, approved: empty, readOnly: true })).filesystem.writeRoots).toEqual([]);
    await mkdir(join(workspace, "src"));
    const scoped = await compileSandboxPolicy({ workspaceRoot: workspace, approved: empty, executionPolicy: { writeScope: ["src"], executeScope: ["*"] } });
    expect(scoped.filesystem.writeRoots).toEqual([{ path: join(workspace, "src"), kind: "tree", origin: "workspace" }]);
    const denied = await compileSandboxPolicy({ workspaceRoot: workspace, approved: empty, resourceDenials: { readPaths: [join(workspace, "secret")], writePaths: [] } });
    expect(denied.filesystem.denyRead).toEqual([join(workspace, "secret")]);
    expect(denied.filesystem.writeRoots.some((root) => root.origin === "git")).toBe(false);
    expect(denied.filesystem.protectedObjects).toEqual(expect.arrayContaining([{ path: join(workspace, "secret"), kind: "tree", reason: "explicit-deny" }]));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("MCP stdio policies grant only the declared targets and none to delegated Agents", async () => {
  const { root, workspace } = await repository();
  try {
    const signal = new AbortController().signal;
    const declared = { network: [{ kind: "loopback" as const, protocol: "tcp" as const, port: 4200, operation: "connect" as const }], write: [] };
    expect((await compileMcpSandboxPolicy({}, declared, workspace, signal)).network.loopback).toEqual([{ protocol: "tcp", port: 4200, operation: "connect" }]);
    await expect(compileMcpSandboxPolicy({ restrictedDelegation: true }, declared, workspace, signal)).rejects.toThrow("delegated Agent");
    await expect(compileMcpSandboxPolicy({}, { network: [{ kind: "internet" }], write: [] }, workspace, signal)).rejects.toThrow("internet");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an MCP server declaring a Host-owned loopback port is refused with the reason", async () => {
  const { root, workspace } = await repository();
  try {
    const targets = { network: [{ kind: "loopback" as const, protocol: "tcp" as const, port: 4777, operation: "connect" as const }], write: [] };
    await expect(compileMcpSandboxPolicy({}, targets, workspace, new AbortController().signal, undefined, { hostOwnedPorts: [4777, 51_000] }))
      .rejects.toThrow("loopback port 4777, which it cannot be granted");
    // The reserved pools are refused whether or not anything listens there now (4th review §2), and so is
    // any other port a Chili listener registered.
    for (const port of [47_500, 47_599, 47_600, 47_727, 51_000]) {
      const declared = { network: [{ kind: "loopback" as const, protocol: "tcp" as const, port, operation: "connect" as const }], write: [] };
      await expect(compileMcpSandboxPolicy({}, declared, workspace, new AbortController().signal, undefined, { hostOwnedPorts: [51_000] }))
        .rejects.toThrow(`loopback port ${port}`);
    }
    const other = { network: [{ kind: "loopback" as const, protocol: "tcp" as const, port: 5432, operation: "connect" as const }], write: [] };
    expect((await compileMcpSandboxPolicy({}, other, workspace, new AbortController().signal, undefined, { hostOwnedPorts: [4777] })).network.loopback)
      .toEqual([{ protocol: "tcp", port: 5432, operation: "connect" }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a sub-agent's MCP stdio server is bound by that sub-agent's delegation", async () => {
  const { root, workspace } = await repository();
  try {
    const signal = new AbortController().signal;
    await mkdir(join(workspace, "src"));
    const none = { network: [], write: [] };
    const scoped = await compileMcpSandboxPolicy({}, none, workspace, signal, { writeScope: [join(workspace, "src")] });
    expect(scoped.filesystem.writeRoots).toEqual([{ path: join(workspace, "src"), kind: "tree", origin: "workspace" }]);
    await expect(compileMcpSandboxPolicy({}, none, workspace, signal, { read: [] })).rejects.toThrow("read scope");
    const loopback = { network: [{ kind: "loopback" as const, protocol: "tcp" as const, port: 4200, operation: "connect" as const }], write: [] };
    await expect(compileMcpSandboxPolicy({}, loopback, workspace, signal, { network: [] })).rejects.toThrow("exceed");
    expect((await compileMcpSandboxPolicy({}, loopback, workspace, signal, { network: ["loopback"] })).network.loopback).toHaveLength(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("MCP write targets are canonicalized before the delegation check: a symlink cannot write outside the scope", async () => {
  const { symlink } = await import("node:fs/promises");
  const { root, workspace } = await repository();
  try {
    await mkdir(join(workspace, "src"));
    await mkdir(join(root, "outside"));
    // src/escape -> ../../outside: inside the delegated scope by name, outside it in reality.
    await symlink(join(root, "outside"), join(workspace, "src", "escape"));
    const declared = { network: [], write: [{ path: join(workspace, "src", "escape", "data.json"), kind: "file" as const }] };
    await expect(compileMcpSandboxPolicy({}, declared, workspace, new AbortController().signal, { writeScope: [join(workspace, "src")], extraWrite: [] }))
      .rejects.toThrow("exceed");
  } finally { await rm(root, { recursive: true, force: true }); }
});
