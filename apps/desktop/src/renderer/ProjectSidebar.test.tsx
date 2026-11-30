import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { DesktopProject } from "../shared/contracts.js";
import { ProjectTaskPreview } from "./ProjectSidebar.js";

const project = (tasks: number, overrides: Partial<DesktopProject> = {}): DesktopProject => ({
  id: "codex", path: "/w/codex", phase: "healthy", runningCount: 0, attentionCount: 0, tasksLoaded: true, pinnedTasks: [],
  recentTasks: Array.from({ length: tasks }, (_, index) => ({ id: `t${index}`, title: `任务 ${index}`, status: "active" as const, updatedAt: 1_000 - index })),
  ...overrides,
});

const preview = (value: DesktopProject, extra: { pendingSessionId?: string; taskTotal?: number } = {}) => renderToStaticMarkup(
  <ProjectTaskPreview project={value} name="codex" tasks={value.recentTasks} disabled={false} onOpen={() => undefined} onMore={() => undefined} {...extra} />);

test("a background folder lists its tasks with the open folder's rows, so switching folders restyles nothing", () => {
  const html = preview(project(3));
  expect(html).toContain('<section class="session-section project-preview"><div class="session-list">');
  expect(html.match(/class="session-entry"/g)).toHaveLength(3);
  expect(html).toContain('<button class="session-row " type="button" title="任务 0" aria-label="Open 任务 0 in codex">');
  expect(html).toContain('<span class="session-copy"><span class="session-title">任务 0</span><span class="session-meta">');
  expect(html).not.toContain("project-task-row");
});

test("the task a pending switch opens is highlighted as soon as it is clicked", () => {
  const html = preview(project(3), { pendingSessionId: "t1" });
  expect(html).toContain('<button class="session-row selected" type="button" title="任务 1"');
  expect(html.match(/session-row selected/g)).toHaveLength(1);
});

test("展开更多会话 keeps the count the folder had when it was open", () => {
  expect(preview(project(8), { taskTotal: 46 })).toContain('aria-label="展开更多会话">展开更多会话<span>41</span></button>');
  expect(preview(project(8))).toContain('aria-label="展开更多会话">展开更多会话</button>');
  expect(preview(project(3), { taskTotal: 3 })).not.toContain("展开更多会话");
});

test("a folder whose tasks have not loaded draws nothing rather than an empty, padded list", () => {
  expect(preview(project(0, { tasksLoaded: false }))).toBe("");
  expect(preview(project(0))).toContain("还没有会话");
});
