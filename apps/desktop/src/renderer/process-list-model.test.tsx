import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChiliEvent } from "@chili/protocol";
import type { RuntimeSnapshot } from "../shared/contracts.js";
import { ProcessList } from "./ProcessList.js";
import { formatClock, processLeaseSummary, processList } from "./process-list-model.js";
import { appendRuntimeEvent, presentSession } from "./view-model.js";

const started = (sessionId: string, processId: string, command: string, startedAt: number, extra: Record<string, unknown> = {}) => ({
  id: `start_${processId}`, type: "process.started", sessionId, time: startedAt,
  payload: { sessionId, processId, command, cwd: "/repo", startedAt, status: "running", ...extra },
}) as unknown as ChiliEvent;

test("the process list shows root and sub-agent processes with status, start time and their grant", () => {
  let snapshot: RuntimeSnapshot = { sessionId: "root", events: [], agents: [{ agentId: "child", parentAgentId: "root", name: "server", path: "/root/server", state: "running" }] as never, pendingApprovals: [], pendingInputs: [] };
  snapshot = appendRuntimeEvent(snapshot, started("root", "proc_dev", "bun run dev\n--port 3000", 1_000, {
    leaseSummary: { scope: "once", grants: [{ kind: "loopback", label: "可连接 localhost:3000" }] },
  }));
  snapshot = appendRuntimeEvent(snapshot, started("child", "proc_watch", "bun test --watch", 2_000));
  snapshot = appendRuntimeEvent(snapshot, started("root", "proc_old", "make build", 500));
  snapshot = appendRuntimeEvent(snapshot, { id: "settle_old", type: "process.settled", sessionId: "root", time: 900,
    payload: { sessionId: "root", processId: "proc_old", command: "make build", cwd: "/repo", startedAt: 500, status: "exited", finishedAt: 900, exitCode: 2 } } as unknown as ChiliEvent);
  snapshot = appendRuntimeEvent(snapshot, started("other", "proc_foreign", "rm -rf build", 3_000));

  const list = processList({ runtime: presentSession(snapshot).runtime, rootSessionId: "root", agents: snapshot.agents, now: 61_000 });
  expect(list.running).toBe(2);
  expect(list.rows.map((row) => row.id)).toEqual(["proc_watch", "proc_dev", "proc_old"]);
  const dev = list.rows.find((row) => row.id === "proc_dev")!;
  expect(dev).toMatchObject({ command: "bun run dev", owner: "当前会话", lease: "本次 · 可连接 localhost:3000", statusText: "运行中 · 1 分 0 秒", startedLabel: formatClock(1_000) });
  expect(list.rows[0]).toMatchObject({ owner: "子 Agent server" });
  expect(list.rows[0]?.lease).toBeUndefined();
  expect(list.rows[2]).toMatchObject({ failed: true, running: false, statusText: "已退出（代码 2）· 运行了 0 秒" });

  const html = renderToStaticMarkup(<ProcessList list={list} stop={async () => undefined} />);
  expect(html).toContain("2 个运行中，共 3 个");
  expect(html).toContain("授权：本次 · 可连接 localhost:3000");
  expect(html).toContain('aria-label="停止 bun run dev"');
  expect(html).toContain('aria-label="停止 bun test --watch"');
  expect(html).not.toContain('aria-label="停止 make build"');
  expect(renderToStaticMarkup(<ProcessList list={list} />)).not.toContain(">停止</button>");
  expect(renderToStaticMarkup(<ProcessList list={{ rows: [], running: 0 }} />)).toContain("没有后台进程");
});

test("lease summaries accept a ready label or a scope with grants, escaped, and ignore anything else", () => {
  expect(processLeaseSummary({ leaseSummary: "本次 · 可连接 localhost:3000" })).toBe("本次 · 可连接 localhost:3000");
  expect(processLeaseSummary({ leaseSummary: { label: "本会话 · 公网\u202e" } })).toBe("本会话 · 公网\\u{202e}");
  expect(processLeaseSummary({ leaseSummary: { source: "session", grants: ["可监听 localhost:5173", { label: "可连接 /tmp/agent.sock" }] } }))
    .toBe("本会话 · 可监听 localhost:5173、可连接 /tmp/agent.sock");
  expect(processLeaseSummary({ leaseSummary: 42 })).toBeUndefined();
  expect(processLeaseSummary({})).toBeUndefined();
});
