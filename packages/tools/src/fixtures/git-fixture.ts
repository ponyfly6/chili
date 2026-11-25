import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Test-only Git environment isolated from the developer's own configuration. */
export interface GitFixture {
  root: string;
  home: string;
  env: Record<string, string>;
  git(cwd: string, args: readonly string[]): Promise<string>;
  cleanup(): Promise<void>;
}

export async function createGitFixture(prefix: string): Promise<GitFixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  const globalConfig = join(home, ".gitconfig");
  await writeFile(globalConfig, "[user]\n\tname = Chili Test\n\temail = chili@example.invalid\n[init]\n\tdefaultBranch = main\n[protocol \"file\"]\n\tallow = always\n", "utf8");
  const env: Record<string, string> = {
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_TERMINAL_PROMPT: "0",
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  };
  return {
    root,
    home,
    env,
    async git(cwd, args) {
      const result = await execFileAsync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env, maxBuffer: 4_000_000 });
      return result.stdout;
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** A repository with one commit. */
export async function initRepository(fixture: GitFixture, path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  await fixture.git(path, ["init", "-q"]);
  await writeFile(join(path, "README.md"), "fixture\n", "utf8");
  await fixture.git(path, ["add", "README.md"]);
  await fixture.git(path, ["commit", "-q", "--no-verify", "-m", "init"]);
  return realpath(path);
}
