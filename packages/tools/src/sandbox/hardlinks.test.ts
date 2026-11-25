import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { HardlinkScanError, scanWriteRootHardlinks } from "./hardlinks.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try { chmodSync(join(root, "ws", "locked"), 0o700); } catch { /* not every case locks */ }
    rmSync(root, { recursive: true, force: true });
  }
});

function layout(): { root: string; ws: string; outside: string; git: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-hl-scan-")));
  roots.push(root);
  const ws = join(root, "ws");
  const outside = join(root, "outside");
  const git = join(root, "gitdir");
  for (const path of [ws, outside, git, join(ws, "src")]) mkdirSync(path, { recursive: true });
  return { root, ws, outside, git };
}

test("links whose names are all inside writable roots are safe", async () => {
  const { ws, git } = layout();
  writeFileSync(join(ws, "a"), "a");
  linkSync(join(ws, "a"), join(ws, "src", "b"));
  writeFileSync(join(git, "obj"), "o");
  linkSync(join(git, "obj"), join(ws, "obj-alias"));
  const result = await scanWriteRootHardlinks({ writeRoots: [{ path: ws, kind: "tree" }, { path: git, kind: "tree" }] });
  expect(result.protectedObjects).toEqual([]);
  expect(result.unsafeInodes).toBe(0);
});

test("a workspace name for an inode that also lives outside the write roots is protected", async () => {
  const { ws, outside } = layout();
  writeFileSync(join(outside, "secret"), "s");
  linkSync(join(outside, "secret"), join(ws, "src", "alias"));
  writeFileSync(join(ws, "plain"), "p");
  const result = await scanWriteRootHardlinks({ writeRoots: [{ path: ws, kind: "tree" }] });
  expect(result.protectedObjects).toEqual([{ path: join(ws, "src", "alias"), kind: "file", reason: "hardlink-alias" }]);
  expect(result.unsafeInodes).toBe(1);
});

test("an alias of a protected object inside the workspace is protected too", async () => {
  const { ws } = layout();
  mkdirSync(join(ws, ".git"));
  writeFileSync(join(ws, ".git", "config"), "[core]\n");
  linkSync(join(ws, ".git", "config"), join(ws, "config-alias"));
  const result = await scanWriteRootHardlinks({
    writeRoots: [{ path: ws, kind: "tree" }],
    readOnly: [{ path: join(ws, ".git", "config"), kind: "file" }],
  });
  expect(result.protectedObjects.map((o) => o.path)).toEqual([join(ws, "config-alias")]);
});

test("pnpm's virtual store is protected as a whole tree and never walked", async () => {
  const { ws, outside } = layout();
  const store = join(ws, "node_modules", ".pnpm");
  mkdirSync(join(store, "pkg@1"), { recursive: true });
  writeFileSync(join(outside, "content"), "c");
  linkSync(join(outside, "content"), join(store, "pkg@1", "index.js"));
  const result = await scanWriteRootHardlinks({ writeRoots: [{ path: ws, kind: "tree" }] });
  expect(result.protectedObjects).toEqual([{ path: store, kind: "tree", reason: "package-store-link" }]);
});

test("outside aliases elsewhere under node_modules collapse to one read-only node_modules tree", async () => {
  const { ws, outside } = layout();
  mkdirSync(join(ws, "node_modules", "a", "lib"), { recursive: true });
  mkdirSync(join(ws, "node_modules", "b"), { recursive: true });
  for (const [index, target] of [join(ws, "node_modules", "a", "lib", "x.js"), join(ws, "node_modules", "b", "y.js")].entries()) {
    writeFileSync(join(outside, `store-${index}`), "s");
    linkSync(join(outside, `store-${index}`), target);
  }
  const result = await scanWriteRootHardlinks({ writeRoots: [{ path: ws, kind: "tree" }] });
  expect(result.protectedObjects).toEqual([{ path: join(ws, "node_modules"), kind: "tree", reason: "package-store-link" }]);
});

test("file write roots are checked on their own; symlinks are not followed", async () => {
  const { ws, outside } = layout();
  writeFileSync(join(outside, "granted"), "g");
  linkSync(join(outside, "granted"), join(outside, "other-name"));
  symlinkSync(outside, join(ws, "outside-link"));
  const result = await scanWriteRootHardlinks({
    writeRoots: [{ path: ws, kind: "tree" }, { path: join(outside, "granted"), kind: "file" }, { path: join(ws, "missing"), kind: "tree" }],
  });
  expect(result.protectedObjects).toEqual([{ path: join(outside, "granted"), kind: "file", reason: "hardlink-alias" }]);
});

test("a directory that cannot be listed is protected because it cannot be shown alias-free", async () => {
  const { ws } = layout();
  mkdirSync(join(ws, "locked"));
  chmodSync(join(ws, "locked"), 0o300);
  const result = await scanWriteRootHardlinks({ writeRoots: [{ path: ws, kind: "tree" }] });
  expect(result.protectedObjects).toEqual([{ path: join(ws, "locked"), kind: "tree", reason: "hardlink-alias" }]);
});

test("scan limits fail closed with a typed reason", async () => {
  const { ws, outside } = layout();
  for (let index = 0; index < 20; index += 1) writeFileSync(join(ws, `f${index}`), "x");
  await expect(scanWriteRootHardlinks({ writeRoots: [{ path: ws, kind: "tree" }], limits: { maxEntries: 5 } }))
    .rejects.toMatchObject({ name: "HardlinkScanError", reason: "entry_limit" });
  for (let index = 0; index < 3; index += 1) {
    writeFileSync(join(outside, `o${index}`), "o");
    linkSync(join(outside, `o${index}`), join(ws, "src", `alias${index}`));
  }
  const error = await scanWriteRootHardlinks({ writeRoots: [{ path: ws, kind: "tree" }], limits: { maxProtectedObjects: 2 } }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HardlinkScanError);
  expect((error as HardlinkScanError).reason).toBe("protected_object_limit");
  const controller = new AbortController();
  controller.abort();
  await expect(scanWriteRootHardlinks({ writeRoots: [{ path: ws, kind: "tree" }], signal: controller.signal }))
    .rejects.toMatchObject({ reason: "aborted" });
});
