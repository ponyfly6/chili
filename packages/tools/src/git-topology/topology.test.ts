import { afterEach, expect, test } from "bun:test";
import { mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createGitFixture, initRepository, type GitFixture } from "../fixtures/git-fixture.js";
import { findProtectedMatch } from "./protection.js";
import { gitConfigValue, resolveGitTopology } from "./topology.js";
import type { GitTopology } from "./types.js";

const fixtures: GitFixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

async function fixture(): Promise<GitFixture> {
  const created = await createGitFixture("chili-git-topology-");
  fixtures.push(created);
  return created;
}

function topologyFor(git: GitFixture, workspace: string, env: Record<string, string> = {}): Promise<GitTopology> {
  return resolveGitTopology({ workspace, homeDir: git.home, env: { ...git.env, ...env } });
}

function isProtected(topology: GitTopology, path: string): boolean {
  return findProtectedMatch(topology, { paths: [path] }) !== undefined;
}

function protectedPaths(topology: GitTopology): string[] {
  return topology.protectedObjects.map((object) => object.path);
}

function writeRootPaths(topology: GitTopology): string[] {
  return topology.writeRoots.map((root) => root.path);
}

test("an ordinary repository protects control objects and keeps working data writable", async () => {
  const git = await fixture();
  const repo = await initRepository(git, join(git.root, "repo"));
  const topology = await topologyFor(git, repo);

  expect(topology.ok).toBe(true);
  expect(topology.repositories).toHaveLength(1);
  expect(topology.repositories[0]).toMatchObject({ kind: "main", worktree: repo, gitDir: join(repo, ".git"), commonDir: join(repo, ".git"), verified: true });
  expect(writeRootPaths(topology)).toContain(join(repo, ".git"));
  for (const path of [".git/config", ".git/config.lock", ".git/config.worktree", ".git/hooks/pre-commit", ".git/commondir", ".git/worktrees/x/gitdir", ".git/modules/x/config", ".chili/state.json", ".agents/skill.md", ".codex/config.toml"]) {
    expect(isProtected(topology, join(repo, path))).toBe(true);
  }
  for (const path of [".git/index", ".git/index.lock", ".git/HEAD", ".git/objects/ab/cdef", ".git/refs/heads/main", ".git/logs/HEAD", ".git/refs/stash", ".git/ORIG_HEAD", "src/app.ts"]) {
    expect(isProtected(topology, join(repo, path))).toBe(false);
  }
  expect(topology.protectedAncestors).toContain(join(repo, ".git"));
  expect(topology.protectedObjects.find((object) => object.path === join(repo, ".git", "config.worktree"))).toMatchObject({ absent: true, reason: "git-control" });
  expect(topology.repositories[0]!.workingData).toContain(join(repo, ".git", "index.lock"));
});

test("a linked worktree resolves its real gitdir and commondir and verifies the back-pointer", async () => {
  const git = await fixture();
  const main = await initRepository(git, join(git.root, "main"));
  await git.git(main, ["worktree", "add", "-q", "-b", "feature", join(git.root, "wt")]);
  const wt = await realpath(join(git.root, "wt"));
  const topology = await topologyFor(git, wt);

  expect(topology.ok).toBe(true);
  const gitDir = join(main, ".git", "worktrees", "wt");
  expect(topology.repositories[0]).toMatchObject({ kind: "linked-worktree", worktree: wt, gitDir, commonDir: join(main, ".git"), verified: true });
  expect(writeRootPaths(topology)).toEqual(expect.arrayContaining([gitDir, join(main, ".git")]));
  for (const path of [join(wt, ".git"), join(gitDir, "gitdir"), join(gitDir, "commondir"), join(gitDir, "config.worktree"), join(main, ".git", "config"), join(main, ".git", "hooks")]) {
    expect(isProtected(topology, path)).toBe(true);
  }
  for (const path of [join(gitDir, "index"), join(gitDir, "HEAD"), join(main, ".git", "objects", "pack", "x.pack"), join(main, ".git", "refs", "heads", "feature")]) {
    expect(isProtected(topology, path)).toBe(false);
  }
  // Renaming `worktrees/` or the gitdir would escape the pointer protection.
  expect(topology.protectedAncestors).toEqual(expect.arrayContaining([join(main, ".git"), join(main, ".git", "worktrees"), gitDir]));
});

test("submodules are verified through core.worktree and the superproject's modules directory", async () => {
  const git = await fixture();
  await initRepository(git, join(git.root, "upstream"));
  const main = await initRepository(git, join(git.root, "main"));
  await git.git(main, ["submodule", "add", "-q", "../upstream", "libs/sub"]);
  await git.git(main, ["commit", "-q", "--no-verify", "-m", "add submodule"]);
  const subGitDir = join(main, ".git", "modules", "libs", "sub");

  const fromSuper = await topologyFor(git, main);
  expect(fromSuper.ok).toBe(true);
  const submodule = fromSuper.repositories.find((repository) => repository.kind === "submodule");
  expect(submodule).toMatchObject({ worktree: join(main, "libs", "sub"), gitDir: subGitDir, commonDir: subGitDir, verified: true, superproject: main });
  for (const path of [join(main, "libs", "sub", ".git"), join(subGitDir, "config"), join(subGitDir, "hooks", "post-checkout")]) {
    expect(isProtected(fromSuper, path)).toBe(true);
  }
  expect(isProtected(fromSuper, join(subGitDir, "index"))).toBe(false);

  const fromSub = await topologyFor(git, join(main, "libs", "sub"));
  expect(fromSub.repositories[0]).toMatchObject({ kind: "submodule", verified: true });
  expect(writeRootPaths(fromSub)).toContain(subGitDir);
  expect(isProtected(fromSub, join(subGitDir, "config"))).toBe(true);
});

test("forged gitdir pointers never make an outside directory writable", async () => {
  const git = await fixture();
  const workspace = join(git.root, "workspace");
  await mkdir(workspace);
  // A plausible Git directory outside the workspace with no back-pointer.
  const outside = await initRepository(git, join(git.root, "outside"));
  await writeFile(join(workspace, ".git"), `gitdir: ${join(outside, ".git")}\n`, "utf8");
  const forged = await topologyFor(git, workspace);
  expect(forged.repositories[0]).toMatchObject({ gitDir: join(outside, ".git"), verified: false });
  expect(writeRootPaths(forged)).not.toContain(join(outside, ".git"));
  expect(forged.diagnostics.some((diagnostic) => diagnostic.code === "unverified-pointer")).toBe(true);
  expect(isProtected(forged, join(workspace, ".git"))).toBe(true);
  // Git would still read that config and hooks, so they stay protected.
  expect(isProtected(forged, join(outside, ".git", "hooks", "pre-commit"))).toBe(true);

  // Pointing into another repository's worktrees/ without a matching back-pointer.
  const main = await initRepository(git, join(git.root, "main"));
  await git.git(main, ["worktree", "add", "-q", "-b", "other", join(git.root, "other")]);
  await writeFile(join(workspace, ".git"), `gitdir: ${join(main, ".git", "worktrees", "other")}\n`, "utf8");
  const stolen = await topologyFor(git, workspace);
  expect(stolen.repositories[0]).toMatchObject({ kind: "linked-worktree", verified: false });
  expect(writeRootPaths(stolen)).toEqual([]);

  // A relative pointer is resolved against the `.git` file's directory.
  const inside = join(workspace, "meta");
  await mkdir(inside);
  await initRepository(git, join(git.root, "scratch"));
  await rename(join(git.root, "scratch", ".git"), join(inside, "gitdir"));
  await writeFile(join(workspace, ".git"), "gitdir: meta/gitdir\n", "utf8");
  const relative = await topologyFor(git, workspace);
  expect(relative.repositories[0]).toMatchObject({ gitDir: join(await realpath(inside), "gitdir"), verified: false });
  expect(isProtected(relative, join(inside, "gitdir", "config"))).toBe(true);
  expect(isProtected(relative, join(inside, "gitdir", "objects", "x"))).toBe(false);
});

test("effective configuration covers local, worktree, include and includeIf sources", async () => {
  const git = await fixture();
  const repo = await initRepository(git, join(git.root, "repo"));
  await writeFile(join(repo, "shared.gitconfig"), "[core]\n\thooksPath = .githooks\n", "utf8");
  await writeFile(join(repo, "gitdir-only.gitconfig"), "[chili]\n\tgitdir = yes\n", "utf8");
  await writeFile(join(repo, "branch-only.gitconfig"), "[core]\n\thooksPath = branch-hooks\n", "utf8");
  await writeFile(join(repo, "never.gitconfig"), "[chili]\n\tnever = yes\n", "utf8");
  await git.git(repo, ["config", "include.path", "../shared.gitconfig"]);
  await git.git(repo, ["config", `includeIf.gitdir:${git.root}/**.path`, join(repo, "gitdir-only.gitconfig")]);
  await git.git(repo, ["config", "includeIf.onbranch:release/**.path", join(repo, "branch-only.gitconfig")]);
  await git.git(repo, ["config", "includeIf.gitdir:/nowhere/**.path", join(repo, "never.gitconfig")]);
  await git.git(repo, ["config", "extensions.worktreeConfig", "true"]);
  await git.git(repo, ["config", "--worktree", "chili.scope", "worktree"]);

  const topology = await topologyFor(git, repo);
  expect(topology.ok).toBe(true);
  const repository = topology.repositories[0]!;
  expect(gitConfigValue(repository, "chili.gitdir")).toBe("yes");
  expect(gitConfigValue(repository, "chili.never")).toBeUndefined();
  expect(gitConfigValue(repository, "chili.scope")).toBe("worktree");
  expect(gitConfigValue(repository, "core.hooksPath")).toBe(".githooks");
  expect(repository.hooks.effectiveDir).toBe(join(repo, ".githooks"));

  // Every value Git reports for local and worktree scopes (with includes) is seen with the same origin.
  const fromGit = (await git.git(repo, ["config", "--list", "--show-origin", "--show-scope", "--includes"]))
    .split("\n").filter(Boolean).map((line) => line.split("\t"));
  let compared = 0;
  for (const [scope, origin, keyValue] of fromGit) {
    if (scope !== "local" && scope !== "worktree") continue;
    const separator = keyValue!.indexOf("=");
    const key = keyValue!.slice(0, separator);
    const value = keyValue!.slice(separator + 1);
    const ours = repository.config.entries.filter((entry) => entry.key === key && (entry.value ?? "true") === value);
    expect(ours.map((entry) => entry.origin)).toContain(resolve(repo, origin!.replace(/^file:/, "")));
    compared += 1;
  }
  expect(compared).toBeGreaterThan(5);

  for (const path of [
    join(repo, ".git", "config"), join(repo, ".git", "config.worktree"), join(repo, "shared.gitconfig"), join(repo, "gitdir-only.gitconfig"),
    // Inactive onbranch and gitdir includes are protected: a sandboxed branch switch could activate them.
    join(repo, "branch-only.gitconfig"), join(repo, "never.gitconfig"),
    join(repo, ".githooks", "pre-commit"), join(repo, "branch-hooks", "pre-commit"), join(repo, ".git", "hooks", "pre-commit"),
  ]) {
    expect(isProtected(topology, path)).toBe(true);
  }
  expect(isProtected(topology, join(repo, "README.md"))).toBe(false);
});

test("hooks paths, husky forwarders and global configuration are protected", async () => {
  const git = await fixture();
  const repo = await initRepository(git, join(git.root, "repo"));
  await mkdir(join(repo, ".husky", "_"), { recursive: true });
  await writeFile(join(repo, ".husky", "_", "h"), "#!/usr/bin/env sh\n. \"$(dirname \"$0\")/h\"\n", "utf8");
  await writeFile(join(repo, ".husky", "pre-commit"), "npm test\n", "utf8");
  await git.git(repo, ["config", "core.hooksPath", ".husky/_"]);
  const husky = await topologyFor(git, repo);
  expect(husky.repositories[0]!.hooks.effectiveDir).toBe(join(repo, ".husky", "_"));
  expect(isProtected(husky, join(repo, ".husky", "pre-commit"))).toBe(true);
  expect(isProtected(husky, join(repo, ".husky", "new-hook"))).toBe(true);

  // An absolute hooksPath from the global file, and a hook symlinked to a tracked script.
  const absoluteHooks = join(git.root, "global-hooks");
  await mkdir(absoluteHooks);
  await git.git(repo, ["config", "--unset", "core.hooksPath"]);
  await writeFile(join(git.home, ".gitconfig"), `[core]\n\thooksPath = ${absoluteHooks}\n`, { flag: "a" });
  await mkdir(join(repo, "scripts"));
  await writeFile(join(repo, "scripts", "pre-push.sh"), "#!/bin/sh\n", "utf8");
  await symlink(join(repo, "scripts", "pre-push.sh"), join(repo, ".git", "hooks", "pre-push"));
  await writeFile(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\n# File generated by pre-commit: https://pre-commit.com\n", "utf8");
  const global = await topologyFor(git, repo);
  expect(global.repositories[0]!.hooks.effectiveDir).toBe(absoluteHooks);
  for (const path of [join(absoluteHooks, "pre-commit"), join(git.home, ".gitconfig"), join(repo, "scripts", "pre-push.sh"), join(repo, ".pre-commit-config.yaml")]) {
    expect(isProtected(global, path)).toBe(true);
  }
  expect(isProtected(global, join(repo, "scripts", "other.sh"))).toBe(false);
});

test("include cycles and dangling protected links are reported, and the version tracks control changes", async () => {
  const git = await fixture();
  const repo = await initRepository(git, join(git.root, "repo"));
  const base = await topologyFor(git, repo);
  expect(base.version).toBe((await topologyFor(git, repo)).version);

  await git.git(repo, ["config", "core.hooksPath", ".githooks"]);
  const changedConfig = await topologyFor(git, repo);
  expect(changedConfig.version).not.toBe(base.version);

  await rm(join(repo, ".git", "hooks"), { recursive: true });
  await mkdir(join(repo, ".git", "hooks"));
  expect((await topologyFor(git, repo)).version).not.toBe(changedConfig.version);

  await writeFile(join(repo, "a.gitconfig"), "[include]\n\tpath = b.gitconfig\n", "utf8");
  await writeFile(join(repo, "b.gitconfig"), "[include]\n\tpath = a.gitconfig\n", "utf8");
  await git.git(repo, ["config", "include.path", "../a.gitconfig"]);
  const cycle = await topologyFor(git, repo);
  expect(cycle.ok).toBe(false);
  expect(cycle.diagnostics.some((diagnostic) => diagnostic.code === "include-depth" && diagnostic.severity === "fatal")).toBe(true);
  await git.git(repo, ["config", "--unset", "include.path"]).catch(() => "");
  await writeFile(join(repo, ".git", "config"), (await Bun.file(join(repo, ".git", "config")).text()).replace(/\[include\][^[]*/, ""), "utf8");

  // A dangling hook link protects the path it would run.
  await symlink(join(repo, "tools", "hook.sh"), join(repo, ".git", "hooks", "post-merge"));
  const dangling = await topologyFor(git, repo);
  expect(dangling.ok).toBe(true);
  expect(isProtected(dangling, join(repo, "tools", "hook.sh"))).toBe(true);
});

test("a workspace without a repository protects creation of its root .git entry", async () => {
  const git = await fixture();
  const workspace = join(git.root, "plain");
  await mkdir(join(workspace, "packages", "fixture", ".git"), { recursive: true });
  const topology = await topologyFor(git, workspace, { GIT_CEILING_DIRECTORIES: git.root });
  expect(topology.repositories).toEqual([]);
  expect(isProtected(topology, join(await realpath(workspace), ".git", "hooks", "pre-commit"))).toBe(true);
  // Nested fixture repositories are ordinary workspace data.
  expect(isProtected(topology, join(await realpath(workspace), "packages", "fixture", ".git", "config"))).toBe(false);
  expect(protectedPaths(topology)).toContain(join(await realpath(workspace), ".chili"));
});
