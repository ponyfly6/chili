import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { SandboxPolicy } from "../contract.js";
import { createMacOsSeatbeltBackend } from "./backend.js";
import { allExited } from "./probe.js";
import { reaperArguments } from "./reaper.js";

const suite = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? describe : describe.skip;
const backend = createMacOsSeatbeltBackend();
const offline: SandboxPolicy = {
  filesystem: { readAll: true, denyRead: [], writeRoots: [], protectedObjects: [], protectedAncestors: [] },
  network: { loopback: [], unixSockets: [], lan: [] },
};
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function prepared(script: string) {
  return backend.prepareLaunch({ argv: ["/bin/bash", "--noprofile", "--norc", "-c", script], cwd: "/", env: { PATH: "/usr/bin:/bin" }, policy: offline });
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

suite("Seatbelt reaper", () => {
  test("a sweep never reaches processes outside its own launch, including a concurrent launch with the same profile", async () => {
    const outsideCanary = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    cleanups.push(() => outsideCanary.kill("SIGKILL"));
    const b = await prepared("echo B_READY; exec /bin/sleep 30");
    const launchB = spawn(b.executable, [...b.args], { env: b.env, stdio: ["ignore", "pipe", "ignore"] });
    cleanups.push(() => launchB.kill("SIGKILL"));
    await new Promise<void>((resolve) => launchB.stdout.once("data", () => resolve()));

    // Launch A ends at once, so its watcher sends kill(-1, SIGKILL) inside A's sandbox.
    const a = await prepared("/bin/sleep 30 & echo $!");
    const result = spawnSync(a.executable, [...a.args], { env: a.env, encoding: "utf8" });
    const aChild = Number(result.stdout.trim());
    expect(await allExited([aChild], 3_000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(alive(outsideCanary.pid!)).toBe(true);
    expect(alive(launchB.pid!)).toBe(true);
    expect(launchB.exitCode).toBeNull();
  }, 20_000);

  test("a host file on stdout is refused before the command runs", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-reaper-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const launch = await prepared("echo RAN");
    const out = openSync(join(root, "out"), "w");
    const result = spawnSync(launch.executable, [...launch.args], { env: launch.env, stdio: ["ignore", out, "pipe"], encoding: "utf8" });
    closeSync(out);
    expect(result.status).toBe(126);
    expect(result.stderr).toContain("host file on descriptor 1");
    expect(readFileSync(join(root, "out"), "utf8")).toBe("");
  });

  test("argument validation", () => {
    expect(() => reaperArguments({}, [])).toThrow("needs a command");
    expect(() => reaperArguments({}, ["A=B"])).toThrow('cannot contain "="');
    expect(() => reaperArguments({ "BAD=KEY": "x" }, ["/bin/true"])).toThrow("Invalid environment entry");
    expect(reaperArguments({ A: "1" }, ["/bin/echo", "hi"]).slice(-4)).toEqual(["1", "A=1", "/bin/echo", "hi"]);
  });
});
