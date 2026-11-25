import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveChiliMemoryDirectories } from "@chili/core";
import { resolveHostExecutionIdentity } from "./identity.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function git(cwd: string, home: string, args: readonly string[]): Promise<string> {
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig") };
  return (await execFileAsync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], { cwd, env })).stdout.trim();
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-host-git-probe-")));
  roots.push(root);
  const home = join(root, "home");
  await mkdir(home);
  await writeFile(join(home, ".gitconfig"), "[user]\n\tname = t\n\temail = t@example.invalid\n[protocol \"file\"]\n\tallow = always\n", "utf8");
  const repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await git(repo, home, ["init", "-q"]);
  await writeFile(join(repo, "README.md"), "x\n", "utf8");
  await git(repo, home, ["add", "README.md"]);
  await git(repo, home, ["commit", "-q", "--no-verify", "-m", "init"]);
  return { root, home, repo: await realpath(repo) };
}

test("Host project probes never execute repository configuration or Git itself", async () => {
  const { root, repo } = await fixture();
  // A repository-controlled fsmonitor that records any execution.
  const marker = join(root, "fsmonitor-ran");
  const monitor = join(root, "fsmonitor.sh");
  await writeFile(monitor, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, "utf8");
  await chmod(monitor, 0o755);
  await writeFile(join(repo, ".git", "config"), `${await Bun.file(join(repo, ".git", "config")).text()}[core]\n\tfsmonitor = ${monitor}\n`, "utf8");
  // A `git` earlier on PATH proves that no Git process is started at all.
  const shadow = join(root, "shadow-bin");
  const gitMarker = join(root, "git-ran");
  await mkdir(shadow);
  await writeFile(join(shadow, "git"), `#!/bin/sh\ntouch '${gitMarker}'\nexit 1\n`, "utf8");
  await chmod(join(shadow, "git"), 0o755);

  const originalPath = process.env.PATH;
  process.env.PATH = `${shadow}:${originalPath ?? ""}`;
  try {
    const identity = await resolveHostExecutionIdentity({ cwd: join(repo, "src"), chiliHome: join(root, "profile") });
    const memory = await resolveChiliMemoryDirectories({ cwd: join(repo, "src"), chiliHome: join(root, "profile") });
    expect(identity.projectRoot).toBe(repo);
    expect(memory.projectId).toBe(identity.projectId);
  } finally {
    process.env.PATH = originalPath;
  }
  await expect(stat(marker)).rejects.toThrow("ENOENT");
  await expect(stat(gitMarker)).rejects.toThrow("ENOENT");
});

test("file-based project identity matches git rev-parse for main, linked and submodule worktrees", async () => {
  const { root, home, repo } = await fixture();
  await git(repo, home, ["worktree", "add", "-q", "-b", "feature", join(root, "linked")]);
  const upstream = join(root, "upstream");
  await mkdir(upstream);
  await git(upstream, home, ["init", "-q"]);
  await git(upstream, home, ["commit", "-q", "--allow-empty", "--no-verify", "-m", "u"]);
  await git(repo, home, ["submodule", "add", "-q", "../upstream", "libs/up"]);
  const plain = join(root, "plain");
  await mkdir(plain);

  for (const cwd of [repo, join(repo, "src"), join(root, "linked"), join(repo, "libs", "up")]) {
    const [toplevel, common] = (await git(cwd, home, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])).split("\n");
    const identity = await resolveHostExecutionIdentity({ cwd, chiliHome: join(root, "profile") });
    expect(identity.projectRoot).toBe(await realpath(toplevel!));
    const expectedKey = await realpath(common!);
    expect(identity.projectId).toBe(`project_${createHash("sha256").update(expectedKey).digest("hex").slice(0, 32)}`);
    const memory = await resolveChiliMemoryDirectories({ cwd, chiliHome: join(root, "profile") });
    expect(memory.projectId).toBe(identity.projectId);
  }
  // Linked worktrees share the main repository's project identity.
  const main = await resolveHostExecutionIdentity({ cwd: repo, chiliHome: join(root, "profile") });
  const linked = await resolveHostExecutionIdentity({ cwd: join(root, "linked"), chiliHome: join(root, "profile") });
  expect(linked.projectId).toBe(main.projectId);
  expect(linked.projectRoot).not.toBe(main.projectRoot);
  // Outside any repository the canonical directory is the project.
  const none = await resolveHostExecutionIdentity({ cwd: plain, chiliHome: join(root, "profile"), projectRoot: plain });
  expect(none.projectRoot).toBe(await realpath(plain));
});
