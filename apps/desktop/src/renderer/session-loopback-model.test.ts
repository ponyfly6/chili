import { expect, test } from "bun:test";
import { parseDesktopRequest } from "../shared/contracts.js";
import { processLeaseSummary } from "./process-list-model.js";
import { SESSION_LOOPBACK_WARNING, sessionLoopbackChip } from "./composer-controls-model.js";

test("the composer offers session loopback only for a saved root conversation in a restricted mode", () => {
  const scope = { connect: true, listen: false, note: "macOS 上暂不包含监听端口" };
  expect(sessionLoopbackChip({ rootSessionId: "session_a" as never, allowSessionLoopback: false, sessionLoopback: scope }, "auto-review"))
    .toEqual({ on: false, label: "会话回环", title: expect.stringContaining("macOS 上暂不包含监听端口") });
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
