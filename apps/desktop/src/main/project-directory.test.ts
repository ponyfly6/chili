import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listProjectDirectory } from "./project-directory.js";

let temp: string;
let root: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "chili-file-tree-"));
  root = join(temp, "project");
  await mkdir(root);
});
afterEach(() => rm(temp, { recursive: true, force: true }));

test("lists one directory in natural order, hides non-git defaults, and resolves safe links", async () => {
  for (const name of [".git", ".github", "dir2", "Dir10", "node_modules"]) await mkdir(join(root, name));
  for (const name of [".DS_Store", ".env.example", "file2", "File10", "dir2/nested"]) await writeFile(join(root, name), "");
  await symlink("dir2", join(root, "alias"));
  await symlink("file2", join(root, "file3"));
  await symlink(temp, join(root, "escape"));
  await symlink("missing", join(root, "dangling"));
  execFileSync("mkfifo", [join(root, "pipe")]);
  expect(await listProjectDirectory(root, "")).toEqual({
    path: "", entries: [
      ...[".github", "alias", "dir2", "Dir10"].map(name => ({ name, kind: "directory" as const })),
      ...[".env.example", "file2", "file3", "File10"].map(name => ({ name, kind: "file" as const })),
    ], truncated: false,
  });
  expect(await listProjectDirectory(root, "alias")).toEqual({ path: "alias", entries: [{ name: "nested", kind: "file" }], truncated: false });
  for (const path of ["escape", "../project", temp]) await expect(listProjectDirectory(root, path)).rejects.toThrow(/outside|invalid/i);
  await expect(listProjectDirectory(root, "missing")).rejects.toThrow("does not exist");
  await expect(listProjectDirectory(root, "file2")).rejects.toThrow("not a directory");
});

test("git filters ignored paths, including inside directory links, and preserves tracked matches", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  await writeFile(join(root, ".gitignore"), "*.log\n:ignored\nbuild/\n");
  for (const name of ["build", "node_modules", "src"]) await mkdir(join(root, name));
  for (const name of [":ignored", "tracked.log", "src/show me", "src/drop.log"]) await writeFile(join(root, name), "");
  git("add", "-f", "tracked.log");
  await symlink("src", join(root, "alias"));
  expect((await listProjectDirectory(root, "")).entries.map(e => e.name)).toEqual(["alias", "node_modules", "src", ".gitignore", "tracked.log"]);
  expect((await listProjectDirectory(root, "alias")).entries).toEqual([{ name: "show me", kind: "file" }]);
  expect((await listProjectDirectory(root, "src")).entries).toEqual([{ name: "show me", kind: "file" }]);
});

test("caps the sorted visible entries at 2000", async () => {
  for (let start = 0; start < 2000; start += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, i) => writeFile(join(root, `f${start + i}`), "")));
  }
  expect((await listProjectDirectory(root, "")).truncated).toBe(false);
  await mkdir(join(root, "z"));
  const listing = await listProjectDirectory(root, "");
  expect(listing.truncated).toBe(true);
  expect(listing.entries).toHaveLength(2000);
  expect(listing.entries[0]).toEqual({ name: "z", kind: "directory" });
  expect(listing.entries.at(-1)?.name).toBe("f1998");
});
