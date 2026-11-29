import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectSidebar } from "./ProjectSidebar.js";
import { SessionActivityBadge } from "./SessionList.js";
import { sessionActivity } from "./sidebar-status.js";

test("actionable requests take precedence over processing and queued follow-ups", () => {
  expect(sessionActivity({ status: "running", pendingInput: true, queuedCount: 2 })).toEqual({
    label: "待补充", description: "需要你补充信息，还有 2 条消息待处理", tone: "attention",
  });
  expect(sessionActivity({ status: "waiting_for_approval", queuedCount: 1 })).toEqual({
    label: "待审批", description: "正在等待审批，还有 1 条消息待处理", tone: "attention",
  });
  expect(sessionActivity({ status: "cancelling", pendingInput: true, paused: true })?.label).toBe("正在停止");
});

test("describes running work and retains the queued count in its accessible detail", () => {
  expect(sessionActivity({ status: "running", queuedCount: 3 })).toEqual({
    label: "处理中", description: "正在处理，还有 3 条消息待处理", tone: "working",
  });
  expect(sessionActivity({ status: "idle", queuedCount: 3 })).toEqual({
    label: "待处理 3", description: "3 条消息待处理", tone: "quiet",
  });
});

test("pause comes from the queue, never inferred from a cancelled run", () => {
  expect(sessionActivity({ status: "cancelled" })).toBeUndefined();
  expect(sessionActivity({ status: "cancelled", paused: true, queuedCount: 2 })).toEqual({
    label: "已暂停", description: "已暂停，可继续处理，还有 2 条消息待处理", tone: "quiet",
  });
  expect(sessionActivity({ status: "running", paused: true })?.label).toBe("处理中");
  expect(sessionActivity({ status: "failed" })?.label).toBe("未完成");
});

test("keeps idle, unknown and archived conversations quiet", () => {
  expect(sessionActivity({ status: "idle" })).toBeUndefined();
  expect(sessionActivity({ status: "unknown" })).toBeUndefined();
  expect(sessionActivity({})).toBeUndefined();
  expect(sessionActivity({ status: "running", pendingInput: true, queuedCount: 2, archived: true })).toBeUndefined();
});

test("active work uses a spinner with accessible details and no visible status text", () => {
  {
    const status = "running";
    const html = renderToStaticMarkup(createElement(SessionActivityBadge, { status, queuedCount: 3 }));
    expect(html).toContain('class="activity-spinner"');
    expect(html).toContain('role="img"');
    expect(html).toContain(`aria-label="${sessionActivity({ status, queuedCount: 3 })!.description}"`);
    expect(html.replace(/<[^>]*>/gu, "").trim()).toBe("");
  }
  const waiting = renderToStaticMarkup(createElement(SessionActivityBadge, { status: "waiting_for_approval" }));
  expect(waiting).toContain("待审批");
  expect(waiting).not.toContain("activity-spinner");
  const attention = renderToStaticMarkup(createElement(SessionActivityBadge, { status: "running", pendingInput: true }));
  expect(attention).toContain("待补充");
  expect(attention).not.toContain("activity-spinner");
  expect(renderToStaticMarkup(createElement(SessionActivityBadge, { status: "idle" }))).toBe("");
});

test("project activity uses a static dot and retains the running count for accessibility", () => {
  const html = renderToStaticMarkup(createElement(ProjectSidebar, {
    projects: [{ id: "project", path: "/work/project", phase: "healthy", runningCount: 2, attentionCount: 0,
      tasksLoaded: true, recentTasks: [], pinnedTasks: [] }],
    activeId: "project", selectedSessionId: undefined, revealKey: "", disabled: false,
    onActivate: () => {}, onNewSession: () => {}, children: () => null,
  }));
  expect(html).toContain('class="project-activity-dot"');
  expect(html).not.toContain("activity-spinner");
  expect(html).toContain('aria-label="2 个会话正在处理"');
  expect(html).not.toContain("处理中");
});
