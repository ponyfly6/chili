/**
 * Defect D5: Git pointer and config files that Git reads as soon as they exist
 * are not pre-blocked on Linux; the Host quarantines any a sandboxed tree
 * created. Portable parts run everywhere; the end-to-end part needs the real
 * Linux backend (CHILI_LINUX_SANDBOX_HELPER) and runs only on Linux.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ModelRouter } from "@chili/core";
import type { ChiliEvent, SessionId } from "@chili/protocol";
import { resolveGitTopology, resolveLinuxSandboxHelper } from "@chili/tools";
import { createChiliHost, type ChiliHost } from "./host.js";
import { quarantineCreatedGitObjects, quarantineNotice } from "./git-pointer-quarantine.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" }).toString();

test("a created pointer file is moved to the quarantine with its content, reported, and bumps the Git topology version", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-d5-unit-")));
  try {
    const workspace = join(root, "ws");
    await mkdir(workspace);
    git(workspace, "init", "-q", "-b", "main");
    const before = (await resolveGitTopology({ workspace })).version;
    await writeFile(join(workspace, ".git", "commondir"), "../../elsewhere\n");
    const quarantine = join(root, "home", "run", "quarantine");
    const moved = await quarantineCreatedGitObjects([join(workspace, ".git", "commondir"), join(workspace, ".git", "gitdir")], { directory: quarantine, workspaceRoot: workspace });
    expect(moved.map((object) => object.path)).toEqual([join(workspace, ".git", "commondir")]);
    expect(existsSync(join(workspace, ".git", "commondir"))).toBe(false);
    expect(await readFile(moved[0]!.quarantinedTo, "utf8")).toBe("../../elsewhere\n");
    const batch = readdirSync(quarantine);
    expect(JSON.parse(readFileSync(join(quarantine, batch[0]!, "manifest.json"), "utf8")).objects[0].path).toBe(join(workspace, ".git", "commondir"));
    expect(quarantineNotice(moved[0]!)).toContain(`沙箱进程创建了 Git 指针文件 ${join(workspace, ".git", "commondir")}，已隔离`);
    expect(quarantineNotice(moved[0]!)).toContain("它可能改变 Git 的公共目录或配置");
    // Same files as before, yet a new topology version: approvals bound to the old one no longer match.
    expect((await resolveGitTopology({ workspace })).version).not.toBe(before);
    // Nothing created: nothing moved, no batch.
    expect(await quarantineCreatedGitObjects([join(workspace, ".git", "commondir")], { directory: quarantine, workspaceRoot: workspace })).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const linuxTest = process.platform === "linux" && resolveLinuxSandboxHelper() ? test : test.skip;

interface Harness {
  host: ChiliHost;
  events: ChiliEvent[];
  bash(sessionId: SessionId, input: Record<string, unknown>): Promise<{ status: string; output: string }>;
}

async function withHarness(
  run: (harness: Harness, paths: { workspace: string; chiliHome: string }) => Promise<void>,
  prepare?: (paths: { root: string; workspace: string }) => void,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-d5-host-")));
  const workspace = join(root, "workspace");
  const chiliHome = join(root, "home");
  await mkdir(workspace);
  const pending = new Map<SessionId, Array<Record<string, unknown>>>();
  const model: ModelRouter = { async *stream(input) {
    const next = pending.get(input.sessionId)?.shift();
    if (!next) { yield { type: "text_delta", text: "ok" }; yield { type: "finish", reason: "stop" }; return; }
    yield { type: "tool_call", name: "bash", input: next };
    yield { type: "finish", reason: "tool_use" };
  } };
  // Prepare the repository before the Host computes the workspace topology.
  git(workspace, "init", "-q", "-b", "main");
  await writeFile(join(workspace, "a.txt"), "a\n");
  git(workspace, "add", "a.txt");
  git(workspace, "commit", "-qm", "initial");
  git(workspace, "branch", "other");
  prepare?.({ root, workspace });
  const events: ChiliEvent[] = [];
  const host = await createChiliHost({ cwd: workspace, chiliHome, model: "fake", modelRouter: model, permissionProfile: "auto-review",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, onEvent: (event) => { events.push(event); },
    reviewerModelRouter: { async *stream() {
      yield { type: "text_delta", text: JSON.stringify({ decision: "deny", reason: "fixture" }) };
      yield { type: "finish", reason: "stop" };
    } } });
  try {
    await run({
      host, events,
      async bash(sessionId, input) {
        const before = events.length;
        pending.set(sessionId, [input]);
        await host.service.submitPrompt({ sessionId, text: "run it" });
        const finished = events.slice(before).find((event) => event.type === "tool.call_finished");
        if (finished?.type !== "tool.call_finished") throw new Error("no tool call finished");
        return { status: finished.payload.status, output: `${finished.payload.output ?? ""}${finished.payload.error ?? ""}` };
      },
    }, { workspace, chiliHome });
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}

const commit = (message: string) => `git -c user.name=t -c user.email=t@example.invalid commit -qm ${message}`;

linuxTest("D5 (Linux): everyday Git works in a normal repository and commondir stays absent", async () => {
  await withHarness(async ({ host, bash }, { workspace }) => {
    const session = (await host.service.createSession()).sessionId;
    const result = await bash(session, { command: [
      "echo b > b.txt && git add b.txt", commit("second"),
      "echo dirty >> a.txt && git stash -q && git stash list | wc -l",
      "git switch -q other && git switch -q main && git log --oneline | wc -l && echo GIT_OK",
    ].join(" && ") });
    expect(result.output).toContain("GIT_OK");
    expect(result.output).not.toContain("commondir");
    expect(git(workspace, "log", "--oneline")).toContain("second");
    expect(existsSync(join(workspace, ".git", "commondir"))).toBe(false);
  });
}, 60_000);

linuxTest("D5 (Linux): a pointer file created in the sandbox is quarantined with a [host] warning, also for a background tree", async () => {
  await withHarness(async ({ host, bash, events }, { workspace, chiliHome }) => {
    const session = (await host.service.createSession()).sessionId;
    const result = await bash(session, { command: "echo ../../planted > .git/commondir && echo WROTE" });
    expect(result.output).toContain("WROTE");
    expect(result.output).toContain(`[host] 沙箱进程创建了 Git 指针文件 ${join(workspace, ".git", "commondir")}，已隔离`);
    expect(existsSync(join(workspace, ".git", "commondir"))).toBe(false);
    const quarantine = join(chiliHome, "run", "quarantine");
    const batch = readdirSync(quarantine)[0]!;
    expect(readFileSync(join(quarantine, batch, "1-commondir"), "utf8")).toBe("../../planted\n");
    expect(git(workspace, "status", "--short")).not.toContain("fatal");

    // Background: checked when the tree ends; the completion notice carries the warning.
    const before = events.length;
    const started = await bash(session, { command: "sleep 0.5; echo x > .git/config.worktree", background: true });
    expect(started.status).toBe("completed");
    for (let attempt = 0; attempt < 300 && !events.slice(before).some((event) => event.type === "process.settled"); attempt++) await Bun.sleep(20);
    for (let attempt = 0; attempt < 100 && existsSync(join(workspace, ".git", "config.worktree")); attempt++) await Bun.sleep(20);
    expect(existsSync(join(workspace, ".git", "config.worktree"))).toBe(false);
    expect(readdirSync(quarantine).length).toBe(2);
  });
}, 60_000);

linuxTest("D5 (Linux): a linked worktree and a submodule keep working", async () => {
  await withHarness(async ({ host, bash }, { workspace }) => {
    const session = (await host.service.createSession()).sessionId;
    const result = await bash(session, { command: [
      `cd ${join(workspace, "wt")} && echo d > d.txt && git add d.txt`, commit("in-worktree"), "git log --oneline | wc -l",
      `cd ${join(workspace, "sub")} && echo e > e.txt && git add e.txt`, commit("in-submodule"),
      "echo SUB_AND_WT_OK",
    ].join(" && ") });
    expect(result.output).toContain("SUB_AND_WT_OK");
    expect(git(join(workspace, "wt"), "log", "--oneline")).toContain("in-worktree");
    expect(git(join(workspace, "sub"), "log", "--oneline")).toContain("in-submodule");
    // The submodule's gitdir has no commondir, and none was created.
    expect(existsSync(join(workspace, ".git", "modules", "sub", "commondir"))).toBe(false);
  }, ({ root, workspace }) => {
    // Created on the host before the Host starts, like a user's existing layout.
    git(workspace, "worktree", "add", "-q", "wt", "other");
    const source = join(root, "subsrc");
    execFileSync("git", ["init", "-q", "-b", "main", source]);
    execFileSync("sh", ["-c", "echo s > s.txt"], { cwd: source });
    git(source, "add", "s.txt");
    git(source, "commit", "-qm", "sub-initial");
    git(workspace, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
    git(workspace, "commit", "-qm", "add submodule");
  });
}, 60_000);
