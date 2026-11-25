import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGrepTool } from "./builtins/grep.js";
import { resolveGitCommit } from "./builtins/git-utils.js";
import { createGitFixture, initRepository, type GitFixture } from "./fixtures/git-fixture.js";
import { launchHelperOnHost, type HelperProcessLauncher, type HelperProcessRequest } from "./helper-launcher.js";
import type { ChiliToolExecutionContext } from "./types.js";

const fixtures: GitFixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

function context(cwd: string, launchHelperProcess?: HelperProcessLauncher): ChiliToolExecutionContext {
  return {
    sessionId: "session_launch" as never, turnId: "turn_launch" as never, callId: "call_launch" as never,
    outputArtifactId: "output_launch" as never, cwd, signal: new AbortController().signal,
    registerPersistedOutput: async () => {}, metadata: async () => {}, streamOutput: async () => {},
    ...(launchHelperProcess ? { launchHelperProcess } : {}),
  };
}

function recording(): { requests: HelperProcessRequest[]; launch: HelperProcessLauncher } {
  const requests: HelperProcessRequest[] = [];
  return { requests, launch: async (request) => { requests.push(request); return launchHelperOnHost(request); } };
}

test("both rg phases and the Git filter check and command start through the injected launcher", async () => {
  const git = await createGitFixture("chili-helper-launcher-");
  fixtures.push(git);
  const repo = await initRepository(git, join(git.root, "repo"));
  await writeFile(join(repo, "notes.txt"), "needle\n", "utf8");

  const grep = recording();
  const result = await createGrepTool().execute({ pattern: "needle" }, context(repo, grep.launch));
  expect(result.output).toBe("notes.txt:1:needle");
  expect(grep.requests.map((request) => [request.purpose, request.command, request.options.cwd])).toEqual([
    ["rg-files", "rg", repo],
    ["rg-search", "rg", repo],
  ]);
  // The launcher receives the same guarded argv and pre-spawn authorization as before.
  expect(grep.requests[0]!.args).toEqual(expect.arrayContaining(["--no-config", "--files", "--no-ignore"]));
  expect(typeof grep.requests[1]!.options.beforeSpawn).toBe("function");

  const gitLaunch = recording();
  const head = await resolveGitCommit(context(repo, gitLaunch.launch));
  expect(head).toMatch(/^[a-f0-9]{40}$/);
  expect(gitLaunch.requests.map((request) => request.purpose)).toEqual(["git", "git-filter-check"]);
  for (const request of gitLaunch.requests) {
    expect(request.args.slice(0, 5)).toEqual(["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"]);
  }
});

test("a launcher that cannot start the helper fails the tool without running it on the host", async () => {
  const git = await createGitFixture("chili-helper-launcher-refuse-");
  fixtures.push(git);
  const repo = await initRepository(git, join(git.root, "repo"));
  const refused: HelperProcessLauncher = async () => { throw new Error("backend_unavailable: no sandbox backend"); };
  await expect(createGrepTool().execute({ pattern: "fixture" }, context(repo, refused))).rejects.toThrow("backend_unavailable");
  await expect(resolveGitCommit(context(repo, refused))).rejects.toThrow("backend_unavailable");
  // The factory default is used when the call does not inject one.
  const fallback = recording();
  await createGrepTool({ launchHelperProcess: fallback.launch }).execute({ pattern: "fixture" }, context(repo));
  expect(fallback.requests.map((request) => request.purpose)).toEqual(["rg-files", "rg-search"]);
});
