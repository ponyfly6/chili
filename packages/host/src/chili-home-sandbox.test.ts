/**
 * A custom CHILI_HOME inside the workspace (Linux, real bubblewrap): the whole
 * tree is read-only except `memory/`, which is a writable root mounted on top
 * of it. Compiled by the real policy compiler and run by the real helper.
 * Needs CHILI_LINUX_SANDBOX_HELPER; runs only on Linux.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createLinuxBwrapBackend, EMPTY_PERMISSION_TARGETS, resolveLinuxSandboxHelper } from "@chili/tools";
import { compileSandboxPolicy } from "./sandbox-policy.js";

const linuxTest = process.platform === "linux" && resolveLinuxSandboxHelper() ? test : test.skip;

linuxTest("CHILI_HOME inside the workspace: everything but memory/ stays read-only in the sandbox", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-home-in-ws-")));
  try {
    const workspace = join(root, "ws");
    const home = join(workspace, "state", "chili");
    const target = join(workspace, "linked-target");
    mkdirSync(join(home, "memory"), { recursive: true });
    mkdirSync(target, { recursive: true });
    mkdirSync(join(root, "ptmp"));
    writeFileSync(join(home, "review-settings.json"), "{\"schemaVersion\":2}\n");
    writeFileSync(join(home, "chili.sqlite-wal"), "wal\n");
    writeFileSync(join(home, "memory", "existing.md"), "old\n");
    writeFileSync(join(target, "t.txt"), "target\n");
    symlinkSync(target, join(home, "linked"));

    const policy = await compileSandboxPolicy({ approved: EMPTY_PERMISSION_TARGETS, workspaceRoot: workspace, privateTmp: join(root, "ptmp"), chiliHome: home });
    // What core compiled: the whole home protected, the symlink target too, and memory/ as a write root of its own.
    expect(policy.filesystem.protectedObjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: home, kind: "tree" }), expect.objectContaining({ path: target, kind: "tree" }),
    ]));
    expect(policy.filesystem.writeRoots).toEqual(expect.arrayContaining([expect.objectContaining({ path: join(home, "memory"), kind: "tree" })]));

    const attempts: Array<[string, "ALLOWED" | "DENIED"]> = [
      [`echo x > ${home}/review-settings.json`, "DENIED"],
      [`echo x > ${home}/tmp-$RANDOM-$$.tmp`, "DENIED"],
      [`echo x >> ${home}/chili.sqlite-wal`, "DENIED"],
      [`echo x > ${home}/unknown-new-file`, "DENIED"],
      [`ln -sfn /tmp ${home}/linked`, "DENIED"], // replacing the top-level symlink itself
      [`echo x > ${home}/linked/t.txt`, "DENIED"], // writing its target through it
      [`echo new > ${home}/memory/new.md`, "ALLOWED"],
      [`echo more >> ${home}/memory/existing.md`, "ALLOWED"],
      [`mv ${home}/memory ${home}/x`, "DENIED"], // a mount point
    ];
    const script = [
      ...attempts.map(([command], index) => `(${command}) 2>/dev/null && echo "ALLOWED ${index}" || echo "DENIED ${index}"`),
      // memory/ is a mount of its own on top of the read-only home; report why the move fails.
      `awk '$5 == "${home}/memory" { print "MEMORY_MOUNT", $6 }' /proc/self/mountinfo`,
      `mv ${home}/memory ${home}/y 2>&1 | sed 's/^/MV_ERROR /'`,
    ].join("\n");
    const backend = createLinuxBwrapBackend({ workspaceRoot: workspace, killGraceMs: 300 });
    const launch = await backend.prepareLaunch({ argv: ["/bin/bash", "-c", script], cwd: workspace, workspaceRoot: workspace,
      env: { PATH: "/usr/bin:/bin", HOME: join(root, "home") }, policy });
    let output: string;
    try {
      const run = spawnSync(launch.executable, [...launch.args], { cwd: launch.cwd, env: launch.env, encoding: "utf8" });
      expect(run.stderr).toBe("");
      output = run.stdout;
    } finally { await launch.cleanup(); }
    for (const [index, [command, expected]] of attempts.entries()) {
      expect(`${expected === "ALLOWED" ? "ALLOWED" : "DENIED"} ${index} ${command}`).toBe(`${output.includes(`ALLOWED ${index}\n`) ? "ALLOWED" : "DENIED"} ${index} ${command}`);
    }

    expect(output).toMatch(/MEMORY_MOUNT rw/);
    expect(output).toMatch(/MV_ERROR .*(Device or resource busy|Read-only file system)/);
    console.log(output.split("\n").filter((line) => line.startsWith("MEMORY_MOUNT") || line.startsWith("MV_ERROR")).join("\n"));

    // Nothing protected changed on the host; memory/ did.
    expect(readFileSync(join(home, "review-settings.json"), "utf8")).toBe("{\"schemaVersion\":2}\n");
    expect(readFileSync(join(home, "chili.sqlite-wal"), "utf8")).toBe("wal\n");
    expect(() => lstatSync(join(home, "unknown-new-file"))).toThrow();
    expect(readlinkSync(join(home, "linked"))).toBe(target);
    expect(readFileSync(join(target, "t.txt"), "utf8")).toBe("target\n");
    expect(readFileSync(join(home, "memory", "new.md"), "utf8")).toBe("new\n");
    expect(readFileSync(join(home, "memory", "existing.md"), "utf8")).toBe("old\nmore\n");
    expect(lstatSync(join(home, "memory")).isDirectory()).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
