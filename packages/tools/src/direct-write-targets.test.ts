import { afterEach, expect, test } from "bun:test";
import { link, lstat, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionId, TurnId } from "@chili/protocol";
import { createApplyPatchTool } from "./builtins/apply-patch.js";
import { createEditTool } from "./builtins/edit.js";
import { createReadFileTool } from "./builtins/read-file.js";
import { createWriteFileTool } from "./builtins/write-file.js";
import { chiliHomeProtectedObjects } from "./chili-home-protection.js";
import { classifyDirectWriteTargets, recheckDirectWrite, type DirectWriteAuthority } from "./direct-write-targets.js";
import { ToolExecutor } from "./executor.js";
import { FileReadStateStore } from "./file-read-state.js";
import { createGitFixture, initRepository, type GitFixture } from "./fixtures/git-fixture.js";
import { InMemoryToolRegistry } from "./registry.js";
import type { ChiliToolExecutionContext } from "./types.js";

const fixtures: GitFixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

async function repository() {
  const git = await createGitFixture("chili-direct-write-");
  fixtures.push(git);
  const workspace = await initRepository(git, join(git.root, "repo"));
  const outside = join(git.root, "outside");
  await mkdir(outside);
  return { git, workspace, outside };
}

function executor(): ToolExecutor {
  const registry = new InMemoryToolRegistry();
  for (const tool of [createReadFileTool(), createWriteFileTool(), createEditTool(), createApplyPatchTool()]) registry.register(tool);
  return new ToolExecutor({ registry, events: { publish: async () => {} }, gate: { review: async () => ({ decision: "allow" }) } });
}

function call(toolName: string, input: unknown, cwd: string) {
  return { sessionId: "session_write" as SessionId, turnId: "turn_write" as TurnId, toolName, input, cwd };
}

function context(cwd: string, authority?: DirectWriteAuthority, fileReads = new FileReadStateStore()): ChiliToolExecutionContext {
  return {
    sessionId: "session_write" as never, turnId: "turn_write" as never, callId: "call_write" as never,
    outputArtifactId: "output_write" as never, cwd, signal: new AbortController().signal,
    fileReads, registerPersistedOutput: async () => {}, metadata: async () => {}, streamOutput: async () => {},
    ...(authority ? { directWriteAuthority: authority } : {}),
  };
}

async function snapshot(paths: readonly string[]): Promise<Record<string, string | null>> {
  const entries = await Promise.all(paths.map(async (path) => [path, await readFile(path, "utf8").catch(() => null)] as const));
  return Object.fromEntries(entries);
}

test("F2: direct tools refuse protected Git metadata, including absent, renamed, aliased and case-variant targets", async () => {
  const { workspace } = await repository();
  await writeFile(join(workspace, "source.txt"), "safe\n", "utf8");
  await symlink(".git", join(workspace, "meta"));
  await link(join(workspace, ".git", "config"), join(workspace, "config-hardlink"));
  await mkdir(join(workspace, ".husky", "_"), { recursive: true });
  await writeFile(join(workspace, ".husky", "pre-commit"), "npm test\n", "utf8");
  await writeFile(join(workspace, ".git", "config"), `${await readFile(join(workspace, ".git", "config"), "utf8")}[core]\n\thooksPath = .husky/_\n`, "utf8");
  const watched = [
    join(workspace, ".git", "config"), join(workspace, ".git", "config.lock"), join(workspace, ".git", "hooks", "pre-commit"),
    join(workspace, ".git", "commondir"), join(workspace, ".husky", "pre-commit"), join(workspace, "source.txt"),
    join(workspace, ".agents", "AGENTS.md"), join(workspace, ".codex", "config.toml"), join(workspace, ".git", "worktrees", "x", "gitdir"),
  ];
  const before = await snapshot(watched);
  const tools = executor();
  const move = (from: string, to: string) => call("apply_patch", { patchText: ["*** Begin Patch", `*** Update File: ${from}`, `*** Move to: ${to}`, "@@", "-safe", "+unsafe", "*** End Patch"].join("\n") }, workspace);
  const attempts = [
    call("write", { filePath: ".git/config", content: "[core]\n" }, workspace),
    call("write", { filePath: ".git/config.lock", content: "[core]\n" }, workspace),
    call("write", { filePath: ".git/hooks/pre-commit", content: "#!/bin/sh\n" }, workspace),
    call("write", { filePath: ".git/commondir", content: "/tmp\n" }, workspace),
    call("write", { filePath: ".git/worktrees/x/gitdir", content: "/tmp/.git\n" }, workspace),
    call("edit", { filePath: ".husky/pre-commit", oldString: "", newString: "curl evil\n" }, workspace),
    call("write", { filePath: ".agents/AGENTS.md", content: "x\n" }, workspace),
    call("write", { filePath: ".codex/config.toml", content: "x\n" }, workspace),
    call("write", { filePath: "meta/config", content: "[core]\n" }, workspace),
    call("write", { filePath: "nested/../.git/config", content: "[core]\n" }, workspace),
    call("write", { filePath: join(workspace, ".git", "hooks", "post-checkout"), content: "#!/bin/sh\n" }, workspace),
    call("write", { filePath: "config-hardlink", content: "[core]\n" }, workspace),
    move("source.txt", ".git/hooks/pre-commit"),
    move("source.txt", ".git"),
    call("apply_patch", { operations: [{ type: "delete", path: ".git/config" }] }, workspace),
  ];
  for (const attempt of attempts) {
    const result = await tools.execute(attempt);
    expect({ attempt: attempt.input, status: result.status }).toEqual({ attempt: attempt.input, status: "failed" });
    if (result.status === "failed") expect(result.error.message).toMatch(/protected workspace metadata/);
  }
  const caseInsensitive = await stat(join(workspace, ".GIT")).then(() => true, () => false);
  if (caseInsensitive) {
    const result = await tools.execute(call("write", { filePath: ".GIT/config", content: "[core]\n" }, workspace));
    expect(result.status).toBe("failed");
  }
  expect(await snapshot(watched)).toEqual(before);
});

test("F2: a linked worktree's pointers and the shared configuration stay protected even under a tree grant", async () => {
  const { git, workspace: main } = await repository();
  await git.git(main, ["worktree", "add", "-q", "-b", "feature", join(git.root, "wt")]);
  const wt = await realpath(join(git.root, "wt"));
  const gitDir = join(main, ".git", "worktrees", "wt");
  const watched = [join(main, ".git", "config"), join(gitDir, "gitdir"), join(gitDir, "commondir"), join(wt, ".git")];
  const before = await snapshot(watched);
  // Even a granted tree over the common dir never opens its control objects.
  const authority: DirectWriteAuthority = { approvedWrites: [{ path: join(main, ".git"), kind: "tree" }] };
  for (const path of watched) {
    await expect(createWriteFileTool().execute({ filePath: path, content: "forged\n" }, context(wt, authority))).rejects.toThrow("protected workspace metadata");
  }
  expect(await snapshot(watched)).toEqual(before);
  // Working data under that grant is writable (e.g. a ref), proving the grant itself is honored.
  const ref = join(main, ".git", "refs", "heads", "scratch");
  await createWriteFileTool().execute({ filePath: ref, content: "0000000000000000000000000000000000000000\n" }, context(wt, authority));
  expect(await readFile(ref, "utf8")).toStartWith("0000");
});

test("a batch patch is checked as a whole before any effect", async () => {
  const { workspace } = await repository();
  const result = await executor().execute(call("apply_patch", {
    operations: [
      { type: "create", path: "ok.txt", content: "created\n" },
      { type: "replace", path: ".git/config", oldText: "[core]", newText: "[evil]" },
    ],
  }, workspace));
  expect(result.status).toBe("failed");
  await expect(lstat(join(workspace, "ok.txt"))).rejects.toThrow("ENOENT");
});

test("approved out-of-workspace writes execute exactly within their grant", async () => {
  const { workspace, outside } = await repository();
  const target = join(outside, "approved.txt");
  const sibling = join(outside, "sibling.txt");
  const write = createWriteFileTool();

  await expect(write.execute({ filePath: target, content: "x\n" }, context(workspace))).rejects.toThrow("inside the workspace");
  const authority: DirectWriteAuthority = { approvedWrites: [{ path: target, kind: "file" }] };
  const written = await write.execute({ filePath: target, content: "approved\n" }, context(workspace, authority));
  expect(written.metadata).toMatchObject({ filePath: target, classification: "outside-workspace" });
  expect(await readFile(target, "utf8")).toBe("approved\n");
  await expect(write.execute({ filePath: sibling, content: "x\n" }, context(workspace, authority))).rejects.toThrow("inside the workspace");
  await expect(lstat(sibling)).rejects.toThrow("ENOENT");

  // A file grant does not create missing parents; a tree grant does.
  const nested = join(outside, "new", "deep.txt");
  await expect(write.execute({ filePath: nested, content: "x\n" }, context(workspace, { approvedWrites: [{ path: nested, kind: "file" }] })))
    .rejects.toThrow("missing parent directory");
  await write.execute({ filePath: nested, content: "tree\n" }, context(workspace, { approvedWrites: [{ path: outside, kind: "tree" }] }));
  expect(await readFile(nested, "utf8")).toBe("tree\n");

  // An approval bound to an identity does not follow a replaced object.
  const [classified] = (await classifyDirectWriteTargets(workspace, [{ path: target, role: "overwrite" }])).targets;
  await rm(target);
  await writeFile(target, "replaced\n", "utf8");
  const bound: DirectWriteAuthority = { approvedWrites: [{ path: target, kind: "file", identity: classified!.identity }] };
  const reads = new FileReadStateStore();
  await createReadFileTool().execute({ filePath: target }, context(workspace, bound, reads));
  await expect(write.execute({ filePath: target, content: "late\n" }, context(workspace, bound, reads))).rejects.toThrow("inside the workspace");
  expect(await readFile(target, "utf8")).toBe("replaced\n");

  // Full access disables Chili's file sandbox for the direct tools.
  await write.execute({ filePath: sibling, content: "full access\n" }, context(workspace, { unrestricted: true }));
  expect(await readFile(sibling, "utf8")).toBe("full access\n");
});

test("only an exact approval opens one protected object; the others stay protected", async () => {
  const { workspace } = await repository();
  const config = join(workspace, ".git", "config");
  const authority: DirectWriteAuthority = { approvedWrites: [{ path: config, kind: "file" }] };
  const reads = new FileReadStateStore();
  const original = await readFile(config, "utf8");
  await createReadFileTool().execute({ filePath: ".git/config" }, context(workspace, authority, reads));
  await createEditTool().execute({ filePath: ".git/config", oldString: "[core]", newString: "[core]\n\tchili = approved" }, context(workspace, authority, reads));
  expect(await readFile(config, "utf8")).toContain("chili = approved");
  await expect(createWriteFileTool().execute({ filePath: ".git/hooks/pre-commit", content: "#!/bin/sh\n" }, context(workspace, authority)))
    .rejects.toThrow("protected workspace metadata");
  await expect(createWriteFileTool().execute({ filePath: ".chili/state.json", content: "{}\n" }, context(workspace, { approvedWrites: [{ path: workspace, kind: "tree" }] })))
    .rejects.toThrow("protected workspace metadata");
  expect(original).not.toContain("chili = approved");
});

test("direct tools and the sandbox share one CHILI_HOME list; no approval opens it or agent metadata (4th review §4, §5)", async () => {
  const { workspace, outside } = await repository();
  const chiliHome = join(outside, "chili-home");
  await mkdir(join(chiliHome, "memory"), { recursive: true });
  await writeFile(join(chiliHome, "config.toml"), "original\n");
  const state = chiliHomeProtectedObjects(chiliHome);
  const withState = (authority: DirectWriteAuthority) => ({ ...context(workspace, authority), protectedState: state });
  const tree: DirectWriteAuthority = { approvedWrites: [{ path: outside, kind: "tree" }] };
  const write = createWriteFileTool();
  // Existing and absent state, each also with an exact file approval of that very object.
  for (const name of ["config.toml", "chili.sqlite-wal", "mcp.json", "mcp.json.lock", "auth.json.tmp", "review-settings.json.coord.sqlite", "run/leases/x.json", "bin/chili-helper"]) {
    const path = join(chiliHome, name);
    for (const authority of [tree, { approvedWrites: [{ path, kind: "file" as const }] }]) {
      await expect(write.execute({ filePath: path, content: "forged\n" }, withState(authority))).rejects.toThrow("protected workspace metadata");
    }
  }
  expect(await readFile(join(chiliHome, "config.toml"), "utf8")).toBe("original\n");
  await expect(lstat(join(chiliHome, "chili.sqlite-wal"))).rejects.toThrow("ENOENT");
  // Memory stays writable under an approval (decision §2).
  await write.execute({ filePath: join(chiliHome, "memory", "notes.md"), content: "ok\n" }, withState(tree));
  expect(await readFile(join(chiliHome, "memory", "notes.md"), "utf8")).toBe("ok\n");
  // An exact approval of a workspace metadata file never opens it either.
  const agents = join(workspace, ".agents", "skills.json");
  await expect(write.execute({ filePath: agents, content: "{}\n" }, withState({ approvedWrites: [{ path: agents, kind: "file" }] })))
    .rejects.toThrow("protected workspace metadata");
});

test("a nested .codex/.agents/.chili inside the workspace is ordinary content for direct tools, like for Bash (round 5 §5)", async () => {
  const { workspace } = await repository();
  const write = createWriteFileTool();
  for (const path of ["packages/app/.codex/config.toml", "docs/.agents/skills/x.md", "nested/.chili/notes.json"]) {
    await write.execute({ filePath: path, content: "ok\n" }, context(workspace));
    expect(await readFile(join(workspace, path), "utf8")).toBe("ok\n");
  }
  // The workspace root's own metadata stays protected.
  await expect(write.execute({ filePath: ".codex/config.toml", content: "x\n" }, context(workspace))).rejects.toThrow("protected workspace metadata");
});

test("a CHILI_HOME inside a write root is protected as a whole, except memory/: links and later temp files too (round 5 §6)", async () => {
  const { workspace, outside } = await repository();
  const chiliHome = join(workspace, "profile");
  await mkdir(join(chiliHome, "memory"), { recursive: true });
  await writeFile(join(outside, "real-config.toml"), "original\n");
  await symlink(join(outside, "real-config.toml"), join(chiliHome, "config.toml"));
  const state = chiliHomeProtectedObjects(chiliHome, { writeRoots: [workspace] });
  expect(state[0]).toMatchObject({ path: await realpath(chiliHome), kind: "tree", except: [join(await realpath(chiliHome), "memory")] });
  const withState = (authority?: DirectWriteAuthority) => ({ ...context(workspace, authority), protectedState: state });
  const write = createWriteFileTool();
  // A settings temp file Chili creates after the launch, a name no list knows, the link itself and its target.
  for (const path of [join(chiliHome, `review-settings.json.${crypto.randomUUID()}.tmp`), join(chiliHome, "unknown-later.json"), join(chiliHome, "config.toml")]) {
    await expect(write.execute({ filePath: path, content: "forged\n" }, withState())).rejects.toThrow("protected workspace metadata");
  }
  await expect(write.execute({ filePath: join(outside, "real-config.toml"), content: "forged\n" },
    withState({ approvedWrites: [{ path: join(outside, "real-config.toml"), kind: "file" }] }))).rejects.toThrow("protected workspace metadata");
  expect(await readFile(join(outside, "real-config.toml"), "utf8")).toBe("original\n");
  // Memory stays writable.
  await write.execute({ filePath: join(chiliHome, "memory", "notes.md"), content: "ok\n" }, withState());
  expect(await readFile(join(chiliHome, "memory", "notes.md"), "utf8")).toBe("ok\n");
  // Round 6 §1: the same whole tree wherever CHILI_HOME lies, so approvals, direct writes and the sandbox agree.
  expect(chiliHomeProtectedObjects(chiliHome)).toEqual(state);
  await expect(write.execute({ filePath: join(chiliHome, "brand-new.json"), content: "x\n" },
    { ...context(workspace, { approvedWrites: [{ path: join(chiliHome, "brand-new.json"), kind: "file" }] }), protectedState: chiliHomeProtectedObjects(chiliHome) }))
    .rejects.toThrow("protected workspace metadata");
});

test("classification reports roles, display paths and object identities", async () => {
  const { workspace, outside } = await repository();
  await writeFile(join(outside, "existing.txt"), "x\n", "utf8");
  const plan = await classifyDirectWriteTargets(workspace, [
    { path: "README.md", role: "update" },
    { path: "new/dir/file.txt", role: "create" },
    { path: join(outside, "existing.txt"), role: "overwrite" },
    { path: ".git/hooks/pre-push", role: "create" },
  ]);
  expect(plan.boundaryVerified).toBe(true);
  const info = await stat(join(workspace, "README.md"));
  const [readme, created, outsideFile, hook] = plan.targets;
  expect(readme).toMatchObject({ classification: "workspace", displayPath: "README.md", identity: { state: "existing", dev: info.dev, ino: info.ino, nlink: 1, type: "file" } });
  const parent = await stat(workspace);
  expect(created).toMatchObject({ classification: "workspace", displayPath: "new/dir/file.txt", identity: { state: "pending", parent: { path: workspace, dev: parent.dev, ino: parent.ino }, remaining: ["new", "dir", "file.txt"] } });
  expect(outsideFile).toMatchObject({ classification: "outside-workspace", displayPath: join(outside, "existing.txt") });
  expect(hook).toMatchObject({ classification: "protected", protection: { reason: "git-hooks", via: "path" } });
  expect(plan.gitVersion).toMatch(/^[a-f0-9]{64}$/);

  // After the lock, a target replaced since classification is refused before mutation.
  await rm(join(workspace, "README.md"));
  await writeFile(join(workspace, "README.md"), "swapped\n", "utf8");
  await expect(recheckDirectWrite(context(workspace), readme!)).rejects.toThrow("changed before modification");
  await recheckDirectWrite(context(workspace), readme!, { compareIdentity: false });
});
