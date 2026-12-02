import { expect, test } from "bun:test";
import type { HistoryMessage } from "@chili/protocol";
import type { HistoryPart } from "@chili/protocol";
import { agentsByTask, assessToolFailures, codeModeHeadline, conversationStatusNote, failureReasonText, mergeHistoryParts, overlayLiveText, conversationTasks, formatElapsed, formatStepDuration, historyToolStatus, historyToolTitle, isProcessPart, messageTime, outputTail, processEntries, reasoningSnippet, taskBlocks, thinkingLabel, toolRunLabel, workAlerts, workDoneLabel, workItems, workLiveLine } from "./conversation-timeline-model.js";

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
test("a finished work log is one quiet line, and only failures nothing recovered from leave it", () => {
  expect(workDoneLabel([tool("a", "completed"), tool("b", "completed")], "8 分 6 秒")).toBe("已工作 8 分 6 秒");
  expect(workDoneLabel([tool("a", "completed")])).toBe("工作过程");
  expect(workDoneLabel([tool("a", "completed"), tool("b", "cancelled")], "13 秒")).toBe("已停止 · 已工作 13 秒");
  // Self-corrected failure followed by a completed step stays inside the log.
  expect(workAlerts([tool("a", "failed", { errorSummary: "exit 1" }), tool("b", "completed")], false)).toEqual([]);
  expect(workAlerts([tool("a", "rejected", { errorSummary: "会删除用户目录", subject: "rm -rf ~/x" }), tool("b", "completed")], false))
    .toEqual([{ callId: "a", kind: "blocked", title: "审查拦截 · 运行命令 rm -rf ~/x", text: "会删除用户目录" }]);
  expect(workAlerts([tool("a", "failed", { errorSummary: "exit 1" })], false)).toEqual([{ callId: "a", kind: "failed", title: "未成功 · 运行命令", text: "exit 1" }]);
  // A running task may still retry a failed step, so it waits; a review block needs the person now.
  expect(workAlerts([tool("a", "failed", { errorSummary: "exit 1" })], true)).toEqual([]);
  expect(workAlerts([tool("a", "rejected")], true).map((alert) => alert.kind)).toEqual(["blocked"]);
});

test("procedural self-corrected failures stay quiet while side-effect, sandbox, and unrecovered failures remain prominent", () => {
  const waitScriptError = "Code mode script: TypeError: not a function\nTool calls (earlier effects are not undone): agent_wait (ok), agent_wait (ok), agent_wait (ok)";
  const recoveredParts = [
    tool("g1", "failed", { toolName: "glob", errorSummary: "Brace expansion is not supported" }),
    tool("g2", "completed", { toolName: "glob" }),
    tool("cm1", "failed", { toolName: "code_mode", errorSummary: waitScriptError }),
    tool("cm2", "completed", { toolName: "code_mode" }),
  ];
  expect(workAlerts(recoveredParts, false)).toEqual([]);
  const recoveredMap = assessToolFailures(recoveredParts);
  expect(recoveredMap.get("g1")).toEqual({ impact: "recovered" });
  expect(recoveredMap.get("cm1")).toEqual({ impact: "recovered" });

  // Side effects before code_mode failed are NOT undone and must stay prominent with a clear consequence.
  const editFailure = [
    tool("cm_edit", "failed", {
      toolName: "code_mode",
      errorSummary: "Code mode script: TypeError: boom\nTool calls (earlier effects are not undone): edit (ok), write (ok)",
    }),
    tool("fix", "completed", { toolName: "read" }),
  ];
  expect(workAlerts(editFailure, false)).toEqual([{ callId: "cm_edit", kind: "failed", title: "未成功 · 执行操作", text: "这一步改了 2 个文件后失败，改动未撤销" }]);
  expect(assessToolFailures(editFailure).get("cm_edit")).toEqual({
    impact: "impactful",
    consequence: "这一步改了 2 个文件后失败，改动未撤销",
  });

  // Loaded child tools override truncated errorSummary and deduplicate edits to the same file.
  const truncatedEdit = [
    tool("cm_trunc", "failed", { toolName: "code_mode", errorSummary: "Code mode script: TypeError: boom" }),
    tool("later", "completed", { toolName: "read" }),
  ];
  const children = new Map([["cm_trunc", [
    { id: "c1", name: "edit", status: "completed", subject: "src/a.ts", startedAt: 0, updatedAt: 0 },
    { id: "c2", name: "edit", status: "completed", subject: "src/a.ts", startedAt: 0, updatedAt: 0 },
    { id: "c3", name: "write", status: "completed", subject: "src/b.ts", startedAt: 0, updatedAt: 0 },
  ]]]);
  expect(assessToolFailures(truncatedEdit, { codeModeChildren: children }).get("cm_trunc")).toEqual({
    impact: "impactful",
    consequence: "这一步改了 2 个文件后失败，改动未撤销",
  });

  // Structured sandbox / review denials stay prominent even if later steps completed,
  // while ordinary command errors containing words like "Permission denied" or "rejected" do not trigger false positives.
  const sandboxParts = [
    tool("sb", "failed", { toolName: "bash", denialKind: "sandbox", errorSummary: "macOS Seatbelt is not available on this host." }),
    tool("ok", "completed", { toolName: "read" }),
  ];
  expect(assessToolFailures(sandboxParts).get("sb")).toEqual({ impact: "impactful" });
  expect(workAlerts(sandboxParts, false).map((alert) => alert.callId)).toEqual(["sb"]);

  const ordinaryAuthOrGitErrors = [
    tool("ssh", "failed", { toolName: "bash", errorSummary: "git@github.com: Permission denied (publickey)." }),
    tool("push", "failed", { toolName: "bash", errorSummary: "! [rejected] main -> main (non-fast-forward)" }),
    tool("ok", "completed", { toolName: "bash" }),
  ];
  expect(assessToolFailures(ordinaryAuthOrGitErrors).get("ssh")).toEqual({ impact: "recovered" });
  expect(assessToolFailures(ordinaryAuthOrGitErrors).get("push")).toEqual({ impact: "recovered" });
  expect(workAlerts(ordinaryAuthOrGitErrors, false)).toEqual([]);

  // Builtin read-only tools (activate_skill, present_file) and backend readOnly: true flags
  // never trigger false side-effect warnings inside a failed code_mode step.
  const readOnlyCodeMode = [
    tool("cm_ro_fallback", "failed", {
      toolName: "code_mode",
      errorSummary: "Code mode script: TypeError\nTool calls (earlier effects are not undone): activate_skill (ok), present_file (ok)",
    }),
    tool("cm_ro_flag", "failed", { toolName: "code_mode", errorSummary: "Code mode script: TypeError" }),
    tool("done", "completed", { toolName: "read" }),
  ];
  const roChildren = new Map([["cm_ro_flag", [
    { id: "c1", name: "bash", status: "completed", readOnly: true, subject: "git status", startedAt: 0, updatedAt: 0 },
    { id: "c2", name: "mcp__docs__lookup", status: "completed", readOnly: true, startedAt: 0, updatedAt: 0 },
  ]]]);
  expect(assessToolFailures(readOnlyCodeMode, { codeModeChildren: roChildren }).get("cm_ro_fallback")).toEqual({ impact: "recovered" });
  expect(assessToolFailures(readOnlyCodeMode, { codeModeChildren: roChildren }).get("cm_ro_flag")).toEqual({ impact: "recovered" });
  expect(workAlerts(readOnlyCodeMode, false, { codeModeChildren: roChildren })).toEqual([]);

  // If the whole round ended in failure, earlier failures remain impactful.
  expect(assessToolFailures(recoveredParts, { taskFailed: true }).get("cm1")).toEqual({ impact: "impactful" });
  expect(workAlerts(recoveredParts, false, { taskFailed: true }).map((alert) => alert.callId)).toEqual(["g1", "cm1"]);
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
  expect(workLiveLine([tool("a", "validating", { subject: "bun test" })])).toBe("正在运行命令…");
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
  expect(workDoneLabel([tool("a", "completed"), tool("b", "interrupted")], "2 分 1 秒")).toBe("已中断 · 已工作 2 分 1 秒");
  expect(historyToolStatus("interrupted")).toBe("已中断");
  expect(conversationStatusNote([], "s", "failed", "input_execution_interrupted")).toBe(`处理未完成：${failureReasonText("input_execution_interrupted")}`);
  expect(failureReasonText("input_execution_interrupted")).toContain("继续处理");
  expect(failureReasonText("Provider returned 529")).toBe("Provider returned 529");
});

const text = (id: string, value: string, extra: Partial<HistoryPart> = {}): HistoryPart => ({ id, type: "text", text: value, hasMore: false, ...extra });
const thought = (id: string, value: string): HistoryPart => ({ id, type: "reasoning", text: value, hasMore: false });
const call = (id: string, toolName: string, status: string, subject?: string): HistoryPart =>
  ({ id, type: "tool_call", callId: id, toolName, status, text: "", hasMore: true, ...(subject ? { subject } : {}) });
const turn = (id: string, role: HistoryMessage["role"], parts: HistoryPart[]): HistoryMessage => ({ id, workId: "w", sessionId: "s", role, createdAt: 1, parts });

const blockIds = (blocks: ReturnType<typeof taskBlocks>) => blocks.map((block) => block.kind === "public"
  ? block.message.parts.map((part) => part.id).join("+") || block.message.id
  : `work[${block.messages.flatMap((message) => message.parts.length ? message.parts.map((part) => part.id) : [message.id]).join("+")}]`);

test("a task's whole process is one work log; only the reply after the last step stays outside", () => {
  const messages = [
    turn("u", "user", [text("u1", "fix the form")]),
    turn("a1", "assistant", [thought("r1", "look first"), call("c1", "read", "completed", "Login.tsx"), text("t1", "")]),
    turn("t", "tool", [call("c2", "bash", "failed", "bun test")]),
    turn("a2", "assistant", [text("p1", "测试通过了，接下来更新文档。"), call("c3", "edit", "completed", "README.md")]),
    turn("a3", "assistant", [text("f1", "Done.")]),
  ];
  expect(blockIds(taskBlocks(messages))).toEqual(["u1", "work[r1+c1+c2+p1+c3]", "f1"]);
  expect(taskBlocks(messages)[1]).toMatchObject({ kind: "work", key: "work:u", messages: [{ id: "a1" }, { id: "t" }, { id: "a2" }] });
  // A simple answer without any steps has no work log at all.
  expect(blockIds(taskBlocks([turn("u", "user", [text("u1", "hi")]), turn("a", "assistant", [text("f1", "Hello")])]))).toEqual(["u1", "f1"]);
  // Something the person types mid-task starts a new log; the reply before it stays readable.
  expect(blockIds(taskBlocks([...messages.slice(0, 3), turn("s", "user", [text("s1", "also docs")]), ...messages.slice(3)])))
    .toEqual(["u1", "work[r1+c1+c2]", "s1", "work[p1+c3]", "f1"]);
});

test("while a task runs, a short trailing note stays in the work log until it reads as an answer", () => {
  const start = [turn("u", "user", [text("u1", "go")]), turn("a1", "assistant", [call("c1", "read", "completed", "a.ts")])];
  expect(blockIds(taskBlocks(start, true))).toEqual(["u1", "work[c1]"]);
  expect(blockIds(taskBlocks([turn("u", "user", [text("u1", "go")])], true))).toEqual(["u1", "work[]"]);
  const note = turn("a2", "assistant", [text("p1", "我先看看测试。")]);
  expect(blockIds(taskBlocks([...start, note], true))).toEqual(["u1", "work[c1+p1]"]);
  const answer = turn("a2", "assistant", [text("f1", "结论如下。\n\n一、这是什么")]);
  expect(blockIds(taskBlocks([...start, answer], true))).toEqual(["u1", "work[c1]", "f1"]);
  expect(blockIds(taskBlocks([...start, note]))).toEqual(["u1", "work[c1]", "p1"]);
  expect(blockIds(taskBlocks([...start, turn("a2", "assistant", [text("f1", "ok", { phase: "final_answer" })])], true))).toEqual(["u1", "work[c1]", "f1"]);
});

test("an unloaded message keeps its place so its parts can be loaded", () => {
  const unloaded = { ...turn("a", "assistant", []), nextPartOffset: 0 };
  expect(taskBlocks([unloaded])).toEqual([{ kind: "public", key: "public:a", message: unloaded }]);
  expect(taskBlocks([turn("b", "assistant", [])])).toEqual([]);
});

test("the opened log folds finished runs of reads into one line, files once each", () => {
  const items = workItems([turn("a", "assistant", [call("r1", "read", "completed", "a.ts"), call("r2", "read", "completed", "a.ts"), call("r3", "read", "completed", "b.ts"),
    thought("t1", "plan"), thought("t2", ""), thought("t3", "more"), call("g1", "grep", "completed", "x"), call("r4", "read", "failed", "c.ts"), call("r5", "read", "completed", "d.ts"),
    text("n1", "我先看一下。"), call("b1", "bash", "completed", "ls")])]);
  expect(items.map((item) => item.kind === "tools" ? `${item.category}:${item.parts.map((part) => part.id).join("+")}`
    : item.kind === "thinking" ? `think:${item.parts.map((part) => part.id).join("+")}` : item.kind === "message" ? item.message.id
      : item.kind === "note" ? `note:${item.parts.map((part) => part.id).join("+")}` : item.part.id))
    .toEqual(["read:r1+r2+r3", "think:t1+t3", "g1", "r4", "r5", "note:n1", "b1"]);
  expect(toolRunLabel("read", [call("r1", "read", "completed", "a.ts"), call("r2", "read", "completed", "a.ts"), call("r3", "read", "completed")]))
    .toEqual({ title: "读取 2 个文件", subjects: ["a.ts"] });
  expect(toolRunLabel("search", [call("g1", "grep", "completed", "x"), call("g2", "glob", "completed", "x")]).title).toBe("搜索 2 次");
});

test("sub-agent and background-command notices both fold into the work log", () => {
  const agentNotice: HistoryMessage = {
    ...turn("n1", "user", [text("nt1", "Agent /root/plugin-cli finished input i1 (completed).\nFinal response:\nDone")]),
    notice: { kind: "agent", agentId: "agent_1", inputId: "i1", outcome: "completed" },
  };
  const processNotice: HistoryMessage = {
    ...turn("n2", "user", [text("nt2", "Background process p1 (bun test) exited with code 0 after 1000 ms.")]),
    notice: { kind: "process", processId: "p1", status: "exited" },
  };
  const blocks = taskBlocks([
    turn("u", "user", [text("u1", "inspect plugins")]),
    turn("a1", "assistant", [call("c1", "agent_spawn", "completed", "plugin-cli")]),
    agentNotice,
    turn("a2", "assistant", [thought("r1", "merging findings"), call("c2", "read", "completed", "README.md")]),
    processNotice,
    turn("a3", "assistant", [text("f1", "All set.")]),
  ]);
  expect(blocks.map((block) => block.kind)).toEqual(["public", "work", "public"]);
  expect(blocks[1]).toMatchObject({ kind: "work", messages: [{ id: "a1" }, { id: "n1" }, { id: "a2" }, { id: "n2" }] });
  expect(workItems((blocks[1] as Extract<typeof blocks[number], { kind: "work" }>).messages).map((item) => item.kind)).toEqual(["tool", "message", "thinking", "tool", "message"]);
});

test("the live line is the latest Chinese stage note, else the current action, never a raw command", () => {
  expect(workLiveLine([text("p1", "工作区有 3 个独立仓库，我并行派 3 个 Agent 分别深入。"), call("b", "bash", "running", "Inspect remaining directories")]))
    .toBe("工作区有 3 个独立仓库，我并行派 3 个 Agent 分别深入。");
  expect(workLiveLine([text("p1", "Let me check the tests."), call("b", "bash", "running", "bun test src/pages")])).toBe("正在运行命令…");
  expect(workLiveLine([call("a", "mcp__docs__search", "running")])).toBe("正在调用工具…");
  expect(workLiveLine([call("a", "read", "completed"), thought("r", "# Plan\n- **check** the `form` first")])).toBe("正在思考…");
  expect(workLiveLine([call("a", "bash", "running")], { waiting: true })).toBe("等待你的批准");
  expect(workLiveLine([call("a", "bash", "completed")], { answering: true })).toBe("正在整理回答…");
  expect(reasoningSnippet("\n## Plan\n- **check** the form\nmore")).toBe("Plan");
});

test("thinking shows how long it took only when every part knows", () => {
  expect(thinkingLabel([{ ...thought("r1", "a"), durationMs: 4_200 }, { ...thought("r2", "b"), durationMs: 1_900 }])).toBe("思考 · 6 秒");
  expect(thinkingLabel([{ ...thought("r1", "a"), durationMs: 4_200 }, thought("r2", "b")])).toBe("思考");
  expect(thinkingLabel([thought("r1", "a")])).toBe("思考");
});

test("message times show the clock today and the date otherwise", () => {
  const now = new Date(2026, 10, 24, 15, 0).getTime();
  expect(messageTime(new Date(2026, 10, 24, 9, 5).getTime(), now)).toBe("09:05");
  expect(messageTime(new Date(2026, 10, 2, 13, 58).getTime(), now)).toBe("11月2日 13:58");
  expect(messageTime(new Date(2025, 0, 3, 8, 0).getTime(), now)).toBe("2025年1月3日 08:00");
});

test("streaming parts grow from the live projection only when it extends history", () => {
  const base: HistoryMessage = { id: "m", sessionId: "s", role: "assistant", createdAt: 1, parts: [
    { id: "t", type: "text", text: "Hello", hasMore: false },
    { id: "done", type: "text", text: "Fixed", hasMore: false, completion: "completed" },
    { id: "cut", type: "text", text: "Long", hasMore: true },
  ] };
  const live = (_message: string, part: string) => ({ t: "Hello world", done: "Fixed and more", cut: "Long and longer" } as Record<string, string>)[part];
  const merged = overlayLiveText(base, live);
  expect(merged.parts.map((part) => part.text)).toEqual(["Hello world", "Fixed", "Long"]);
  expect(overlayLiveText(base, () => "Different")).toBe(base);
  expect(overlayLiveText(base, undefined)).toBe(base);
});
