import { afterEach, expect, test } from "bun:test";
import type { Stats } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplyPatchTool } from "./builtins/apply-patch.js";
import { createEditTool } from "./builtins/edit.js";
import { createWriteFileTool } from "./builtins/write-file.js";
import { writeFileTextIfUnchanged } from "./file-mutation.js";
import type { ChiliToolExecutionContext } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function layout() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-hardlink-")));
  roots.push(root);
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  await mkdir(workspace);
  await mkdir(outside);
  return { workspace, outside };
}

/**
 * Without a read-state store, these cases exercise the writers directly.
 * (Reads of multi-link files are refused only under a path-based read limit;
 * see file-resource-access.test.ts.)
 */
function context(cwd: string): ChiliToolExecutionContext {
  return {
    sessionId: "session_link" as never, turnId: "turn_link" as never, callId: "call_link" as never,
    outputArtifactId: "output_link" as never, cwd, signal: new AbortController().signal,
    registerPersistedOutput: async () => {}, metadata: async () => {}, streamOutput: async () => {},
  };
}

/** An outside inode with a second name inside the workspace. */
async function linkedPair(workspace: string, outside: string, name: string, content: string) {
  const original = join(outside, name);
  await writeFile(original, content, "utf8");
  await chmod(original, 0o640);
  await link(original, join(workspace, name));
  const before: Stats = await stat(original);
  return { original, before };
}

async function expectOutsideUnchanged(original: string, before: Stats, content: string) {
  const after = await stat(original);
  expect(await readFile(original, "utf8")).toBe(content);
  expect({ ino: after.ino, mode: after.mode, mtimeMs: after.mtimeMs, size: after.size })
    .toEqual({ ino: before.ino, mode: before.mode, mtimeMs: before.mtimeMs, size: before.size });
  expect(after.nlink).toBe(1);
}

test("F3: write, edit and apply_patch replace a multi-link file with a new inode and leave the outside link intact", async () => {
  const { workspace, outside } = await layout();
  const cases = [
    {
      name: "write.txt",
      run: async (ctx: ChiliToolExecutionContext) => createWriteFileTool().execute({ filePath: "write.txt", content: "changed\n" }, ctx),
    },
    {
      name: "edit.txt",
      run: async (ctx: ChiliToolExecutionContext) => createEditTool().execute({ filePath: "edit.txt", oldString: "original", newString: "changed" }, ctx),
    },
    {
      name: "patch.txt",
      run: async (ctx: ChiliToolExecutionContext) => createApplyPatchTool().execute({ operations: [{ type: "replace", path: "patch.txt", oldText: "original", newText: "changed" }] }, ctx),
    },
    {
      name: "raw.txt",
      run: async (ctx: ChiliToolExecutionContext) => createApplyPatchTool().execute({ operations: [{ type: "raw_update", path: "raw.txt", chunks: [{ oldLines: ["original"], newLines: ["changed"] }] }] }, ctx),
    },
    {
      name: "overwrite.txt",
      run: async (ctx: ChiliToolExecutionContext) => createEditTool().execute({ filePath: "overwrite.txt", oldString: "", newString: "changed\n" }, ctx),
    },
  ];
  for (const { name, run } of cases) {
    const { original, before } = await linkedPair(workspace, outside, name, "original\n");
    await run(context(workspace));
    const inside = await stat(join(workspace, name));
    expect(await readFile(join(workspace, name), "utf8")).toBe("changed\n");
    expect(inside.ino).not.toBe(before.ino);
    expect(inside.mode & 0o777).toBe(0o640);
    await expectOutsideUnchanged(original, before, "original\n");
  }
  // No temporary files are left behind.
  expect((await readdir(workspace)).filter((entry) => entry.includes(".chili-"))).toEqual([]);
});

test("F3: deleting or moving a multi-link file only removes its own directory entry", async () => {
  const { workspace, outside } = await layout();
  const deleted = await linkedPair(workspace, outside, "delete.txt", "original\n");
  const moved = await linkedPair(workspace, outside, "move.txt", "original\n");
  const ctx = context(workspace);
  await createApplyPatchTool().execute({ operations: [
    { type: "delete", path: "delete.txt" },
    { type: "raw_update", path: "move.txt", movePath: "moved.txt", chunks: [{ oldLines: ["original"], newLines: ["changed"] }] },
  ] }, ctx);
  await expectOutsideUnchanged(deleted.original, deleted.before, "original\n");
  await expectOutsideUnchanged(moved.original, moved.before, "original\n");
  expect(await readFile(join(workspace, "moved.txt"), "utf8")).toBe("changed\n");
});

test("F3: a link created after the read is still never written through", async () => {
  const { workspace, outside } = await layout();
  const target = join(workspace, "late.txt");
  await writeFile(target, "original\n", "utf8");
  // Another process replaces the entry with a link to an outside inode after the check.
  const original = join(outside, "late.txt");
  await writeFile(original, "original\n", "utf8");
  await rm(target);
  await link(original, target);
  const before: Stats = await stat(original);
  await writeFileTextIfUnchanged(target, "changed\n", "original\n");
  await expectOutsideUnchanged(original, before, "original\n");
  expect(await readFile(target, "utf8")).toBe("changed\n");
  // A concurrent creation is never overwritten by an exclusive create.
  await expect(writeFileTextIfUnchanged(target, "again\n", undefined)).rejects.toThrow("EEXIST");
});

test("replacement keeps the file's own write permission", async () => {
  if (process.getuid?.() === 0) return;
  const { workspace } = await layout();
  const target = join(workspace, "readonly.txt");
  await writeFile(target, "original\n", "utf8");
  await chmod(target, 0o444);
  await expect(writeFileTextIfUnchanged(target, "changed\n", "original\n")).rejects.toThrow("EACCES");
  expect(await readFile(target, "utf8")).toBe("original\n");
  expect((await readdir(workspace)).filter((entry) => entry.includes(".chili-"))).toEqual([]);
});
