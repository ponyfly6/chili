import { linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import type { SandboxGrantViolation, SandboxObjectIdentity } from "../contract.js";
import { identityMismatch, watchGrants } from "./grant-identity.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-grant-id-")));
  roots.push(root);
  writeFileSync(join(root, "approved"), "a");
  writeFileSync(join(root, "other"), "o");
  return { root, approved: join(root, "approved"), other: join(root, "other") };
}

function existing(path: string): SandboxObjectIdentity {
  const info = lstatSync(path);
  return { state: "existing", dev: info.dev, ino: info.ino, nlink: info.nlink, type: "file" };
}

const until = async (condition: () => boolean, ms = 2_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
};

test("identity check: unchanged passes; hard-link, rename and symlink swaps and new aliases are reported", () => {
  for (const swap of [
    (f: ReturnType<typeof fixture>) => { unlinkSync(f.approved); linkSync(f.other, f.approved); },
    (f: ReturnType<typeof fixture>) => { renameSync(f.other, f.approved); },
    (f: ReturnType<typeof fixture>) => { unlinkSync(f.approved); symlinkSync(f.other, f.approved); },
    (f: ReturnType<typeof fixture>) => { linkSync(f.approved, join(f.root, "alias")); },
    (f: ReturnType<typeof fixture>) => { unlinkSync(f.approved); },
  ]) {
    const f = fixture();
    const identity = existing(f.approved);
    expect(identityMismatch(f.approved, identity)).toBeUndefined();
    swap(f);
    expect(identityMismatch(f.approved, identity)).toBeString();
  }
});

test("identity check for a pending object: still absent passes; created by someone else or a replaced parent is reported", () => {
  const f = fixture();
  const parent = lstatSync(f.root);
  const pending: SandboxObjectIdentity = { state: "pending", parent: { path: f.root, dev: parent.dev, ino: parent.ino }, remaining: ["new.txt"] };
  const target = join(f.root, "new.txt");
  expect(identityMismatch(target, pending)).toBeUndefined();
  writeFileSync(target, "x");
  expect(identityMismatch(target, pending)).toContain("created by someone else");
  expect(identityMismatch(join(f.root, "elsewhere"), pending)).toContain("approved location");
  const moved = join(f.root, "dir");
  mkdirSync(moved);
  const dirInfo = lstatSync(moved);
  const nested: SandboxObjectIdentity = { state: "pending", parent: { path: moved, dev: dirInfo.dev, ino: dirInfo.ino }, remaining: ["n"] };
  rmSync(moved, { recursive: true });
  mkdirSync(moved);
  expect(identityMismatch(join(moved, "n"), nested)).toContain("was replaced");
});

test("watch: in-place writes are fine; an outside swap is reported once and the watch stops", async () => {
  const f = fixture();
  const seen: SandboxGrantViolation[] = [];
  const stop = watchGrants([{ path: f.approved }], (violation) => seen.push(violation), { intervalMs: 20 });
  writeFileSync(f.approved, "rewritten in place");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(seen).toEqual([]);
  unlinkSync(f.approved);
  linkSync(f.other, f.approved);
  await until(() => seen.length > 0);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.path).toBe(f.approved);
  expect(seen[0]!.reason).toContain("linked to another file");
  renameSync(f.other, join(f.root, "moved"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(seen).toHaveLength(1);
  stop();
});

test("watch tolerates what the sandbox can do itself (delete, recreate a regular file) and reports outside-only states", async () => {
  const f = fixture();
  const target = join(f.root, "pending.txt");
  const seen: SandboxGrantViolation[] = [];
  const stop = watchGrants([{ path: target }], (violation) => seen.push(violation), { intervalMs: 20 });
  // A sandboxed command starts several milliseconds after the watch (spawn, sandbox-exec, bash).
  await new Promise((resolve) => setTimeout(resolve, 10));
  writeFileSync(target, "created by the command");
  unlinkSync(target);
  writeFileSync(target, "recreated by the command");
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(seen).toEqual([]);
  unlinkSync(target);
  symlinkSync(f.other, target);
  await until(() => seen.length > 0);
  expect(seen[0]?.reason).toContain("symlink");
  stop();
});

test("an older single-link file renamed onto the name during the run is reported (dev+ino, birthtime before start)", async () => {
  const f = fixture();
  const seen: SandboxGrantViolation[] = [];
  // "other" was created before the watch started, like any file renamed in from elsewhere.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const stop = watchGrants([{ path: f.approved }], (violation) => seen.push(violation), { intervalMs: 20 });
  renameSync(f.other, f.approved);
  await until(() => seen.length > 0);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.reason).toContain("created before the command started");
  stop();
});

test("boundary: a file created in the same millisecond as the watch start still counts as older", async () => {
  for (let round = 0; round < 20; round += 1) {
    const f = fixture();
    writeFileSync(f.other, "created just before the watch");
    const seen: SandboxGrantViolation[] = [];
    const stop = watchGrants([{ path: f.approved }], (violation) => seen.push(violation), { intervalMs: 10 });
    renameSync(f.other, f.approved);
    await until(() => seen.length > 0, 1_000);
    stop();
    expect({ round, reported: seen.length }).toEqual({ round, reported: 1 });
  }
});

test("cost of the signal: moving an older file onto the name is reported even when the sandbox did it", async () => {
  const f = fixture();
  const older = join(f.root, "older");
  writeFileSync(older, "older");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const seen: SandboxGrantViolation[] = [];
  const stop = watchGrants([{ path: f.approved }], (violation) => seen.push(violation), { intervalMs: 20 });
  unlinkSync(f.approved);
  renameSync(older, f.approved);
  await until(() => seen.length > 0);
  expect(seen[0]?.reason).toContain("created before the command started");
  stop();
});

test("strict mode ends the run on any new inode, including a legitimate delete-and-recreate", async () => {
  const f = fixture();
  const seen: SandboxGrantViolation[] = [];
  const stop = watchGrants([{ path: f.approved }], (violation) => seen.push(violation), { intervalMs: 20, trustBirthtime: false });
  writeFileSync(f.approved, "rewritten in place");
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(seen).toEqual([]);
  unlinkSync(f.approved);
  writeFileSync(f.approved, "recreated");
  await until(() => seen.length > 0);
  expect(seen[0]?.reason).toContain("strict mode");
  stop();
});
