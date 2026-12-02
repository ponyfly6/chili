import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { HistoryMessage, HistoryPart } from "@chili/protocol";
import { WorkLog } from "./ConversationTimeline.js";
import type { ControlTransport } from "./transport.js";

const transport = {} as ControlTransport;
const text = (id: string, value: string): HistoryPart => ({ id, type: "text", text: value, hasMore: false, completion: "completed" });
const thought = (id: string, value: string): HistoryPart => ({ id, type: "reasoning", text: value, hasMore: false, completion: "completed" });
const call = (id: string, toolName: string, status: string, subject?: string, extra: Partial<HistoryPart> = {}): HistoryPart =>
  ({ id, type: "tool_call", callId: id, toolName, status, text: "", hasMore: true, ...(subject ? { subject } : {}), ...extra });
const assistant = (id: string, parts: HistoryPart[]): HistoryMessage => ({ id, sessionId: "s", role: "assistant", createdAt: 1, parts });

const work = [assistant("a1", [
  thought("r1", "The user says understand this project. Let me explore the workspace."),
  text("p1", "工作区有 3 个独立仓库，我并行派 3 个 Agent 分别深入，同时自己看顶层结构。"),
  call("c1", "read", "completed", "AGENTS.md"), call("c2", "read", "completed", "docs/README.md"),
  call("c3", "glob", "failed", "**/{AGENTS.md,README.md}", { errorSummary: "Brace expansion is not supported" }),
  call("c4", "glob", "completed", "**/AGENTS.md"),
  call("c5", "bash", "running", "Inspect remaining directories"),
])];

function render(props: Partial<Parameters<typeof WorkLog>[0]> = {}): string {
  return renderToStaticMarkup(<WorkLog transport={transport} sessionId="s" messages={work} live={false} waiting={false} answering={false}
    startedAt={undefined} duration="8 分 6 秒" agentStrip={null} failureAssessments={new Map([["c3", { impact: "recovered" }]])}
    codeModeChildren={new Map()} taskFailed={false} {...props} />);
}

test("a finished work log is one weak line, 已工作 X ›, with nothing else", () => {
  const html = render();
  expect(html).toContain(">已工作 8 分 6 秒<");
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("›");
  expect(html).not.toContain("work-log-body");
  expect(html).not.toContain("work-log-spinner");
  for (const noise of ["步", "Inspect remaining directories", "AGENTS.md", "已重试", "The user says"]) expect(html).not.toContain(noise);
});

test("a running work log is one line: a thin spinner, the latest Chinese stage note and the elapsed time", () => {
  const html = render({ live: true, startedAt: Date.now() - 133_000, duration: undefined });
  expect(html).toContain("work-log-spinner");
  expect(html).toContain("工作区有 3 个独立仓库，我并行派 3 个 Agent 分别深入，同时自己看顶层结构。");
  expect(html).toMatch(/· 2 分 1[34] 秒/u);
  for (const noise of ["步", "Inspect remaining directories", "history-tool-subject"]) expect(html).not.toContain(noise);
});

test("opened, the log folds reads, hides raw thinking behind one row and keeps retried steps grey", () => {
  const html = render({ expandWork: true });
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain("⌄");
  expect(html).toContain(">思考<");
  expect(html).not.toContain("The user says");
  expect(html).toContain("读取 2 个文件");
  expect(html).toContain("AGENTS.md、docs/README.md");
  expect(html).toContain(">已重试<");
  expect(html).not.toContain("step-pill-failed");
  expect(html).not.toContain("process-steps");
});

test("a review block stays visible outside the collapsed log", () => {
  const blocked = [assistant("a1", [call("c1", "bash", "rejected", "rm -rf ~/.cache/build", { errorSummary: "会删除用户目录下的缓存" }), call("c2", "read", "completed", "a.ts")])];
  const html = render({ messages: blocked, failureAssessments: new Map() });
  expect(html).toContain("审查拦截 · 运行命令 rm -rf ~/.cache/build");
  expect(html).toContain("会删除用户目录下的缓存");
});
