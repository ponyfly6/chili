import { expect, test } from "bun:test";
import { applyRuntimeEvent, createRuntimeView, type ChiliRuntimeView } from "@chili/sdk";
import { parseChiliEvent, type SessionId } from "@chili/protocol";
import { processesViewModel, processStatusText } from "./ProcessesView.js";
import { statusFooterStatusText } from "./StatusFooter.js";
import type { ChatSessionView } from "@chili/sdk";

const rootId = "session_main" as SessionId;

function addSession(view: ChiliRuntimeView, sessionId: SessionId, agent?: { parentSessionId: SessionId; name: string; path: string }): void {
  applyRuntimeEvent(view, parseChiliEvent({
    id: `created_${sessionId}`, type: "session.created", time: 1, sessionId,
    payload: { sessionId, cwd: "/repo", ...(agent ? { agent: { ...agent, policy: {} } } : {}) },
  }));
}

function startProcess(view: ChiliRuntimeView, sessionId: SessionId, processId: string, command: string, startedAt: number): void {
  applyRuntimeEvent(view, parseChiliEvent({
    id: `start_${processId}`, type: "process.started", time: startedAt, sessionId,
    payload: { sessionId, processId, command, cwd: "/repo", startedAt, status: "running" },
  }));
}

function settleProcess(view: ChiliRuntimeView, sessionId: SessionId, processId: string, command: string, startedAt: number, finishedAt: number, exitCode: number): void {
  applyRuntimeEvent(view, parseChiliEvent({
    id: `settle_${processId}`, type: "process.settled", time: finishedAt, sessionId,
    payload: { sessionId, processId, command, cwd: "/repo", startedAt, status: "exited", finishedAt, exitCode },
  }));
}

test("process view lists the session's and its agents' processes, running first", () => {
  const view = createRuntimeView();
  const workerId = "session_worker" as SessionId;
  addSession(view, rootId);
  addSession(view, workerId, { parentSessionId: rootId, name: "worker", path: "/root/worker" });
  addSession(view, "session_other" as SessionId);
  startProcess(view, rootId, "process_dev", "bun run dev\n--watch", 1_000);
  startProcess(view, workerId, "process_test", "bun test", 2_000);
  settleProcess(view, workerId, "process_test", "bun test", 2_000, 9_000, 1);
  startProcess(view, workerId, "process_lint", "bun run lint", 3_000);
  settleProcess(view, workerId, "process_lint", "bun run lint", 3_000, 5_000, 0);
  startProcess(view, "session_other" as SessionId, "process_other", "sleep 100", 1_000);

  const model = processesViewModel({ runtimeView: view, sessionId: rootId, now: 76_000 });
  expect(model.summary).toBe("1 running, 3 total");
  expect(model.runningProcesses).toBe(1);
  expect(model.processes).toEqual([
    { id: "process_dev", sessionId: rootId, command: "bun run dev", status: "running", statusText: "running 1m 15s", owner: "this session", failed: false },
    { id: "process_test", sessionId: workerId, command: "bun test", status: "exited", statusText: "exited 1 after 7s", owner: "agent /root/worker", failed: true },
    { id: "process_lint", sessionId: workerId, command: "bun run lint", status: "exited", statusText: "exited 0 after 2s", owner: "agent /root/worker", failed: false },
  ]);
  expect(processesViewModel({ runtimeView: view })).toEqual({ summary: "0 running, 0 total", runningProcesses: 0, processes: [] });
});

test("process view shows the lease a process tree holds once its launch reports it", () => {
  const view = createRuntimeView();
  addSession(view, rootId);
  startProcess(view, rootId, "process_dev", "bun run dev", 1_000);
  const leaseSummary = { leaseId: "lease_dev", rootSessionId: rootId, actorSessionId: rootId, profile: "request-approval", source: "user",
    scope: "once", backend: "macos-seatbelt", grants: ["可连接 localhost:3000"], label: "本次 · 可连接 localhost:3000" };
  applyRuntimeEvent(view, parseChiliEvent({ id: "snapshot_dev", type: "process.snapshot", time: 1_100, sessionId: rootId,
    payload: { processes: [{ sessionId: rootId, processId: "process_dev", command: "bun run dev", cwd: "/repo", startedAt: 1_000, status: "running", leaseSummary }] } }));
  expect(processesViewModel({ runtimeView: view, sessionId: rootId, now: 2_000 }).processes[0]).toMatchObject({ lease: "本次 · 可连接 localhost:3000" });
});

test("process status text distinguishes signals and failures", () => {
  const base = { sessionId: rootId, processId: "process_dev", command: "bun run dev", cwd: "/repo", startedAt: 0 };
  expect(processStatusText({ ...base, status: "exited", finishedAt: 3_000, signal: "SIGTERM" }, 0)).toBe("exited on SIGTERM after 3s");
  expect(processStatusText({ ...base, status: "failed", finishedAt: 500 }, 0)).toBe("failed after 0s");
  expect(processStatusText({ ...base, status: "stopped", finishedAt: 61_000 }, 0)).toBe("stopped after 1m 1s");
});

test("status footer counts running background processes beside agents", () => {
  const chatView = { status: "idle" } as unknown as ChatSessionView;
  const processes = { summary: "2 running, 2 total", runningProcesses: 2, processes: [] };
  expect(statusFooterStatusText(chatView, true, undefined, processes)).toBe("2 processes");
  expect(statusFooterStatusText(chatView, true, undefined, { ...processes, runningProcesses: 1 })).toBe("1 process");
  expect(statusFooterStatusText(chatView, true, undefined, { ...processes, runningProcesses: 0 })).toBeUndefined();
});
