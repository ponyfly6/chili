import { expect, test } from "bun:test";
import type { HistoryMessage } from "@chili/protocol";
import type { HistoryPart } from "@chili/protocol";
import { agentsByTask, codeModeHeadline, conversationStatusNote, failureReasonText, mergeHistoryParts, conversationTasks, formatElapsed, formatStepDuration, historyToolStatus, historyToolTitle, isProcessPart, outputTail, processEntries, processOverview } from "./conversation-timeline-model.js";

const message = (id: string, workId: string, role: HistoryMessage["role"] = "assistant"): HistoryMessage => ({ id, workId, sessionId: "s", role, createdAt: 1, parts: [{ id: `${id}_text`, type: "text", text: id, hasMore: false }] });
test("loading an earlier page extends the same task without reordering supplements or requiring the whole task", () => {
  const live = [message("progress", "original"), message("supplement", "original", "user"), message("answer", "original"), message("next", "next", "user")];
  const recent = conversationTasks(live);
  expect(recent.map((task) => task.id)).toEqual(["original", "next"]);
  expect(conversationTasks([message("original", "original", "user"), ...live])[0]?.messages.map((item) => item.id)).toEqual(["original", "progress", "supplement", "answer"]);
  expect(recent[0]?.messages.map((item) => item.id)).toEqual(["progress", "supplement", "answer"]);
});
test("progress and final answers stay readable while tools and reasoning form one process", () => {
  expect(isProcessPart({ id: "p", type: "text", text: "progress", phase: "commentary", hasMore: false })).toBe(false);
  expect(isProcessPart({ id: "p", type: "text", text: "answer", phase: "final_answer", hasMore: false })).toBe(false);
  expect(isProcessPart({ id: "p", type: "reasoning", text: "thinking", hasMore: false })).toBe(true);
});
const tool = (id: string, status: string, extra: Partial<HistoryPart> = {}): HistoryPart => ({ id, type: "tool_call", callId: id, toolName: "bash", status, text: "", hasMore: true, ...extra });
test("the process overview stays live while working and collapses to an outcome afterwards", () => {
  expect(processOverview([tool("a", "completed"), tool("b", "running", { subject: "bun test" })], false))
    .toEqual({ state: "running", steps: 2, label: "工作中 · 2 步 · 运行命令 bun test" });
  expect(processOverview([], true).label).toBe("正在思考…");
  expect(processOverview([tool("a", "completed"), tool("b", "completed")], false)).toEqual({ state: "completed", steps: 2, label: "已完成 · 2 步" });
  expect(processOverview([tool("a", "completed"), tool("b", "cancelled")], false).state).toBe("stopped");
  expect(processOverview([tool("a", "failed", { errorSummary: "exit 1" }), tool("b", "completed")], false).label).toBe("已完成 · 2 步 · 1 次未成功：exit 1");
  expect(processOverview([tool("a", "rejected", { errorSummary: "会删除用户目录" }), tool("b", "completed")], false).label)
    .toBe("已完成 · 2 步 · 1 次被审查拦截：会删除用户目录");
  expect(processOverview([tool("a", "rejected"), tool("b", "failed", { errorSummary: "exit 1" })], false).label)
    .toBe("已完成 · 2 步 · 1 次未成功 · 1 次被审查拦截：exit 1");
  expect(processOverview([{ id: "r", type: "reasoning", text: "thinking", hasMore: false }], false).label).toBe("思考过程");
});
test("durations and live output are compact enough for one step row", () => {
  expect(formatStepDuration(420)).toBe("0.4s");
  expect(formatStepDuration(42_000)).toBe("42s");
  expect(formatStepDuration(83_000)).toBe("1m 23s");
  expect(formatElapsed(18_200)).toBe("18 秒");
  expect(formatElapsed(125_000)).toBe("2 分 5 秒");
  expect(outputTail("a\n\nb\nc\nd\ne\n", 3)).toBe("c\nd\ne");
});
test("tool call and result share one display entry across page boundaries", () => {
  const first = message("first", "task");
  first.parts = [{ id: "call_part", type: "tool_call", callId: "call", text: "", hasMore: true }];
  const second = message("second", "task", "tool"); second.parts = [{ ...first.parts[0]!, id: "result_part", type: "tool_result" }];
  expect(conversationTasks([first, second])[0]?.messages.flatMap((item) => item.parts)).toHaveLength(1);
});

test("loaded mixed parts stay in their task process after refresh, without losing later pages", () => {
  const base = message("mixed", "task"); base.nextPartOffset = 32;
  const extra: HistoryMessage = { ...base, nextPartOffset: 64, parts: [...base.parts, { id: "tool", type: "tool_call", callId: "call", status: "completed", hasMore: true, text: "" }] };
  const refreshed = { ...base, parts: [{ ...base.parts[0]!, text: "updated" }] };
  const merged = mergeHistoryParts(refreshed, extra);
  expect(merged.nextPartOffset).toBe(64);
  expect(merged.parts.map((part) => part.id)).toEqual(["mixed_text", "tool"]);
  expect(merged.parts[0]?.text).toBe("updated");
  expect(conversationTasks([merged])[0]?.messages[0]?.parts.filter(isProcessPart)).toHaveLength(1);
  const { nextPartOffset: _, ...complete } = extra;
  expect(mergeHistoryParts(base, complete).nextPartOffset).toBeUndefined();
  expect(mergeHistoryParts({ ...base, partCount: 3 }, complete).nextPartOffset).toBe(2);
});

test("validating tools read as checking in Chinese and keep the process live", () => {
  expect(historyToolStatus("validating")).toBe("检查中");
  expect(historyToolTitle("tool_search")).toBe("查找工具");
  expect(processOverview([tool("a", "validating", { subject: "bun test" })], false))
    .toEqual({ state: "running", steps: 1, label: "工作中 · 1 步 · 运行命令 bun test" });
});

test("adjacent thinking forms one disclosure and empty provider reasoning is hidden", () => {
  const reasoning = (id: string, text: string): HistoryPart => ({ id, type: "reasoning", text, hasMore: false });
  const first = { ...message("first", "task"), parts: [reasoning("r1", "plan"), reasoning("r1_state", ""), tool("a", "completed"), reasoning("r2", "next")] };
  const second = { ...message("second", "task"), parts: [reasoning("r3", "  "), reasoning("r4", "continue"), tool("b", "completed")] };
  const grouped = processEntries([first, second]).map(({ entries }) => entries.map((entry) => entry.kind === "reasoning" ? entry.parts.map((part) => part.id) : entry.part.id));
  expect(grouped).toEqual([[["r1"], "a", ["r2", "r4"]], ["b"]]);
});

test("Code Mode rows that start or wait on agents read as agent work", () => {
  const child = (name: string, subject?: string) => ({ id: `${name}_${subject}`, name, status: "completed", startedAt: 0, updatedAt: 0, ...(subject ? { subject } : {}) });
  expect(codeModeHeadline([child("agent_spawn", "history-arc"), child("agent_spawn", "code-craft"), child("agent_wait")]))
    .toEqual({ title: "安排子任务", subject: "history-arc、code-craft" });
  expect(codeModeHeadline([child("agent_wait", "agent_89522c942668ff7c118c5d1bfb92e283")])).toEqual({ title: "等待子任务" });
  expect(codeModeHeadline([child("read", "README.md")])).toBeUndefined();
});

test("each round shows only the agents it started, so later questions do not inherit earlier delegation", () => {
  const at = (id: string, createdAt: number): HistoryMessage => ({ ...message(id, id, "user"), createdAt });
  const tasks = conversationTasks([at("first", 1_000), at("second", 5_000)]);
  const agents = [{ id: "early", createdAt: 1_200 }, { id: "late", createdAt: 5_100 }, { id: "unloaded", createdAt: 500 }, { id: "legacy" }];
  expect(agentsByTask(agents, tasks).map((group) => group.map((agent) => agent.id))).toEqual([["early"], ["late", "legacy"]]);
  expect(agentsByTask(agents, [])).toEqual([]);
  // The loaded page starts after the agents were created, but the task itself began earlier.
  const midTask = conversationTasks([{ ...message("reply", "first"), createdAt: 4_000, workStartedAt: 1_000 }, at("second", 5_000)]);
  expect(agentsByTask(agents, midTask).map((group) => group.map((agent) => agent.id))).toEqual([["early"], ["late", "legacy"]]);
});

test("a restart reads as an interruption in plain language, never as completed work or a raw code", () => {
  expect(processOverview([tool("a", "completed"), tool("b", "interrupted")], false)).toEqual({ state: "stopped", steps: 2, label: "已中断 · 2 步" });
  expect(historyToolStatus("interrupted")).toBe("已中断");
  expect(conversationStatusNote([], "s", "failed", "input_execution_interrupted")).toBe(`处理未完成：${failureReasonText("input_execution_interrupted")}`);
  expect(failureReasonText("input_execution_interrupted")).toContain("继续处理");
  expect(failureReasonText("Provider returned 529")).toBe("Provider returned 529");
});
