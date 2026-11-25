import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { win32 } from "node:path";
import {
  terminateWindowsProcessTree,
  windowsTaskkillPath,
  type TaskkillProcessLike,
  type TaskkillSpawn,
  type TaskkillSpawnOptions,
  type WindowsTreeKillChild,
} from "./windows-process-tree.js";

interface SpawnCall { command: string; args: string[]; options: TaskkillSpawnOptions }

function fakeChild(pid: number | undefined): WindowsTreeKillChild & { kills: number } {
  return {
    pid,
    kills: 0,
    kill() { this.kills += 1; return true; },
  };
}

/** A fake spawn whose taskkill process emits the given exit code or error on the next tick. */
function fakeSpawn(result: { exitCode?: number | null; error?: Error; throws?: Error; never?: boolean }): { spawnImpl: TaskkillSpawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawnImpl: TaskkillSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    if (result.throws) throw result.throws;
    const emitter = new EventEmitter();
    if (!result.never) {
      setTimeout(() => {
        if (result.error) emitter.emit("error", result.error);
        else emitter.emit("exit", "exitCode" in result ? result.exitCode : 0, null);
      }, 1);
    }
    return emitter as unknown as TaskkillProcessLike;
  };
  return { spawnImpl, calls };
}

describe("terminateWindowsProcessTree", () => {
  test("runs taskkill /T /F by absolute System32 path from the system directory", async () => {
    const { spawnImpl, calls } = fakeSpawn({ exitCode: 0 });
    const child = fakeChild(4242);
    expect(await terminateWindowsProcessTree(child, { spawnImpl, systemRoot: "D:\\WINNT" })).toBe("taskkill");
    expect(calls).toEqual([{
      command: "D:\\WINNT\\System32\\taskkill.exe",
      args: ["/T", "/F", "/PID", "4242"],
      options: { cwd: "D:\\WINNT", stdio: "ignore", windowsHide: true },
    }]);
    expect(child.kills).toBe(0);
  });

  test("treats exit 128 (process not found) as an already-exited tree", async () => {
    const { spawnImpl } = fakeSpawn({ exitCode: 128 });
    const child = fakeChild(7);
    expect(await terminateWindowsProcessTree(child, { spawnImpl, systemRoot: "C:\\Windows" })).toBe("already-exited");
    expect(child.kills).toBe(0);
  });

  test.each([1, 255, null])("falls back to the direct child when taskkill exits %p", async (exitCode) => {
    const { spawnImpl } = fakeSpawn({ exitCode });
    const child = fakeChild(9);
    const reasons: string[] = [];
    expect(await terminateWindowsProcessTree(child, { spawnImpl, systemRoot: "C:\\Windows", onFallback: (event) => reasons.push(event.reason) }))
      .toBe("fallback");
    expect(child.kills).toBe(1);
    expect(reasons).toEqual([`taskkill exited with code ${exitCode ?? "null"}`]);
  });

  test("falls back when taskkill emits a spawn error", async () => {
    const { spawnImpl } = fakeSpawn({ error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) });
    const child = fakeChild(10);
    expect(await terminateWindowsProcessTree(child, { spawnImpl, systemRoot: "C:\\Windows" })).toBe("fallback");
    expect(child.kills).toBe(1);
  });

  test("falls back without throwing when spawn itself throws", async () => {
    const { spawnImpl } = fakeSpawn({ throws: new Error("EPERM") });
    const child = fakeChild(11);
    const reasons: string[] = [];
    await expect(terminateWindowsProcessTree(child, { spawnImpl, systemRoot: "C:\\Windows", onFallback: (event) => reasons.push(event.reason) }))
      .resolves.toBe("fallback");
    expect(child.kills).toBe(1);
    expect(reasons[0]).toContain("EPERM");
  });

  test("falls back when taskkill hangs past its deadline", async () => {
    const { spawnImpl } = fakeSpawn({ never: true });
    const child = fakeChild(12);
    expect(await terminateWindowsProcessTree(child, { spawnImpl, systemRoot: "C:\\Windows", timeoutMs: 20 })).toBe("fallback");
    expect(child.kills).toBe(1);
  });

  test("kills the direct child when there is no pid and never spawns taskkill", async () => {
    const { spawnImpl, calls } = fakeSpawn({ exitCode: 0 });
    const child = fakeChild(undefined);
    expect(await terminateWindowsProcessTree(child, { spawnImpl })).toBe("fallback");
    expect(calls).toHaveLength(0);
    expect(child.kills).toBe(1);
  });

  test("survives a throwing child.kill and a throwing onFallback", async () => {
    const { spawnImpl } = fakeSpawn({ exitCode: 1 });
    const child: WindowsTreeKillChild = { pid: 13, kill() { throw new Error("gone"); } };
    await expect(terminateWindowsProcessTree(child, { spawnImpl, systemRoot: "C:\\Windows", onFallback: () => { throw new Error("observer"); } }))
      .resolves.toBe("fallback");
  });

  test("settles once even if taskkill reports both error and exit", async () => {
    const emitter = new EventEmitter();
    const child = fakeChild(14);
    const outcome = terminateWindowsProcessTree(child, {
      systemRoot: "C:\\Windows",
      spawnImpl: () => {
        setTimeout(() => { emitter.emit("exit", 0, null); emitter.emit("error", new Error("late")); }, 1);
        return emitter as unknown as TaskkillProcessLike;
      },
    });
    expect(await outcome).toBe("taskkill");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(child.kills).toBe(0);
  });

  test("windowsTaskkillPath defaults to C:\\Windows without SystemRoot", () => {
    expect(windowsTaskkillPath("C:\\Windows")).toBe("C:\\Windows\\System32\\taskkill.exe");
  });
});

/**
 * Real processes, Windows only (run by .github/workflows/windows-spike.yml). A PowerShell root
 * starts a long-lived grandchild and records its PID; cancelling must end the grandchild too.
 */
describe.skipIf(process.platform !== "win32")("Windows process tree (real processes)", () => {
  const powershell = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;

  async function startTree(pidFile: string): Promise<ReturnType<typeof import("node:child_process").spawn>> {
    const { spawn } = await import("node:child_process");
    const script = `$p = Start-Process -PassThru -NoNewWindow -FilePath ping.exe -ArgumentList '-n','120','127.0.0.1'; Set-Content -Path '${pidFile}' -Value $p.Id; Wait-Process -Id $p.Id`;
    return spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true });
  }

  async function readPid(pidFile: string): Promise<number> {
    const { readFile } = await import("node:fs/promises");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const text = await readFile(pidFile, "utf8").catch(() => "");
      const pid = Number.parseInt(text.trim(), 10);
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("grandchild pid was never written");
  }

  function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  async function waitGone(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!alive(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return !alive(pid);
  }

  test("taskkill /T ends the grandchild, not just the direct child", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(win32.join(tmpdir(), "chili-tree-"));
    try {
      const root = await startTree(win32.join(dir, "pid.txt"));
      const grandchild = await readPid(win32.join(dir, "pid.txt"));
      expect(alive(grandchild)).toBe(true);
      expect(await terminateWindowsProcessTree(root)).toBe("taskkill");
      expect(await waitGone(grandchild, 10_000)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 40_000);

  test("runProcess cancellation ends the whole tree on win32", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { runProcess } = await import("./process.js");
    const dir = await mkdtemp(win32.join(tmpdir(), "chili-tree-"));
    const pidFile = win32.join(dir, "pid.txt");
    const controller = new AbortController();
    try {
      const script = `$p = Start-Process -PassThru -NoNewWindow -FilePath ping.exe -ArgumentList '-n','120','127.0.0.1'; Set-Content -Path '${pidFile}' -Value $p.Id; Wait-Process -Id $p.Id`;
      const running = runProcess(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], { cwd: dir, signal: controller.signal, timeoutMs: 60_000 });
      const grandchild = await readPid(pidFile);
      controller.abort();
      await expect(running).rejects.toThrow("Process aborted");
      expect(await waitGone(grandchild, 10_000)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
