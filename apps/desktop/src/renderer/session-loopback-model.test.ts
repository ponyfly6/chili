import { expect, test } from "bun:test";
import { parseDesktopRequest } from "../shared/contracts.js";
import { processLeaseSummary } from "./process-list-model.js";
import { SESSION_LOOPBACK_WARNING, sessionLoopbackChip } from "./composer-controls-model.js";

test("the composer offers session loopback only for a saved root conversation in a restricted mode", () => {
  // Decisions §8: the same scope and description on every platform.
  const scope = { connect: true, listen: false };
  const off = sessionLoopbackChip({ rootSessionId: "session_a" as never, allowSessionLoopback: false, sessionLoopback: scope }, "auto-review");
  expect(off).toEqual({ on: false, label: "会话回环", title: "允许本会话的命令连接本机回环上的服务（只放行连接本机服务；启动监听需另行申请）" });
  expect(off?.title).not.toContain("macOS");
  // A Host warning (a Chili listener outside the reserved ports) is shown next to the switch too.
  expect(sessionLoopbackChip({ rootSessionId: "session_a" as never, allowSessionLoopback: true, sessionLoopback: { ...scope, warning: "Chili 服务端口 8080 不在保留端口范围内" } }, "auto-review")?.title)
    .toContain("Chili 服务端口 8080");
  expect(sessionLoopbackChip({ rootSessionId: "session_a" as never, allowSessionLoopback: true, sessionLoopback: scope }, "request-approval"))
    .toMatchObject({ on: true, label: "会话回环：开", title: expect.stringContaining("停止依赖它的命令") });
  expect(sessionLoopbackChip({ rootSessionId: "session_a" as never, sessionLoopback: scope }, "full-access")).toBeUndefined();
  // A host whose sandbox cannot enforce it offers nothing.
  expect(sessionLoopbackChip({ rootSessionId: "session_a" as never }, "auto-review")).toBeUndefined();
  expect(SESSION_LOOPBACK_WARNING).toBe("这会放行本机回环上的其他服务（数据库、开发服务器等），公网、局域网和 Unix socket 仍需单独审批；会话结束后自动失效");
});

test("the IPC request is validated and the process list shows a session-loopback lease", () => {
  expect(parseDesktopRequest({ type: "permissions.session-loopback.set", sessionId: "session_a", enabled: true, expectedRevision: 3 }))
    .toEqual({ type: "permissions.session-loopback.set", sessionId: "session_a", enabled: true, expectedRevision: 3 });
  expect(() => parseDesktopRequest({ type: "permissions.session-loopback.set", sessionId: "session_a", enabled: "yes", expectedRevision: 3 })).toThrow();
  expect(processLeaseSummary({ leaseSummary: { label: "沙箱内 · 会话回环", sessionLoopback: true } })).toBe("沙箱内 · 会话回环");
});
