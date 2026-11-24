import type { ChiliEvent, HistoryMessage, HistoryPart, HistoryTool } from "@chili/protocol";

export function isProcessPart(part: HistoryPart): boolean {
  return part.process === true || Boolean(part.callId) || part.type === "reasoning" || part.type === "compaction";
}

export interface ConversationTask { id: string; messages: HistoryMessage[] }

/**
 * Each Agent belongs to the task during which it was created, so a later question does not
 * inherit earlier delegation. Agents from history that is not loaded stay hidden; records
 * without a creation time (older runtimes) join the latest task.
 */
export function agentsByTask<T extends { createdAt?: number }>(agents: readonly T[], tasks: readonly ConversationTask[]): T[][] {
  const groups: T[][] = tasks.map(() => []);
  const starts = tasks.map((task) => task.messages[0]?.workStartedAt ?? task.messages[0]?.createdAt ?? 0);
  for (const agent of agents) {
    const index = agent.createdAt === undefined ? tasks.length - 1 : starts.findLastIndex((start) => start <= agent.createdAt!);
    if (index >= 0) groups[index]!.push(agent);
  }
  return groups;
}
/** Group only the loaded page slice. A stable server anchor joins page boundaries. */
export function conversationTasks(messages: readonly HistoryMessage[]): ConversationTask[] {
  const tasks: ConversationTask[] = [];
  const seenTools = new Set<string>();
  for (const message of messages) {
    const previous = tasks.at(-1);
    const id = message.workId ?? (message.role === "user" ? message.id : previous?.id ?? message.id);
    const task = previous?.id === id ? previous : { id, messages: [] };
    if (task !== previous) tasks.push(task);
    task.messages.push({ ...message, parts: message.parts.filter((part) => {
      if (!part.callId) return true;
      if (seenTools.has(part.callId)) return false;
      seenTools.add(part.callId); return true;
    }) });
  }
  return tasks;
}

export function historyToolTitle(name: string): string {
  const labels: Record<string, string> = { read: "读取文件", read_file: "读取文件", glob: "查找文件", grep: "搜索内容", search: "搜索内容",
    write: "写入文件", write_file: "写入文件", edit: "修改文件", apply_patch: "修改文件", bash: "运行命令", exec_command: "运行命令",
    write_stdin: "查看命令进展", code_mode: "执行操作", present_file: "展示文件", web_search: "搜索资料", web_fetch: "读取网页",
    mcp_status: "查看 MCP 服务状态", request_user_input: "等待你的回复", agent_spawn: "安排子任务", agent_send: "补充子任务", agent_wait: "等待子任务", agent_list: "查看子任务",
    agent_stop: "停止子任务", agent_resume: "继续子任务", tool_search: "查找工具", process: "查看进程", activate_skill: "启用技能" };
  return labels[name] ?? name;
}

export function historyToolStatus(status: string): string {
  return ({ pending: "准备中", validating: "检查中", running: "执行中", waiting_for_approval: "等待审查", completed: "已完成", failed: "未成功", cancelled: "已停止", rejected: "审查拦截", interrupted: "已中断" } as Record<string, string>)[status] ?? status;
}

export type ProcessState = "running" | "completed" | "warning" | "stopped";
export interface ProcessOverview { state: ProcessState; steps: number; label: string }

/** One line describing a task's tool work: live while active, then a compact outcome. */
export function processOverview(parts: readonly HistoryPart[], active: boolean): ProcessOverview {
  const tools = parts.filter((part) => part.callId);
  const steps = tools.length;
  const current = tools.findLast((part) => part.status === "running" || part.status === "waiting_for_approval" || part.status === "pending" || part.status === "validating");
  if (active || current) {
    const subject = visibleToolSubject(current?.subject);
    const detail = current ? ` · ${historyToolTitle(current.toolName ?? "tool")}${subject ? ` ${subject}` : ""}` : "";
    return { state: "running", steps, label: steps ? `工作中 · ${steps} 步${detail}` : "正在思考…" };
  }
  if (!steps) return { state: "completed", steps, label: parts.some((part) => part.type === "compaction") ? "整理上下文" : "思考过程" };
  if (tools.at(-1)?.status === "cancelled") return { state: "stopped", steps, label: `已停止 · ${steps} 步` };
  // A restart cut the work off; it neither completed nor failed on its own.
  if (tools.some((part) => part.status === "interrupted")) return { state: "stopped", steps, label: `已中断 · ${steps} 步` };
  // Automated review blocking a step is a decision, not a failure; count the two apart.
  const failed = tools.filter((part) => part.status === "failed").length;
  const blocked = tools.filter((part) => part.status === "rejected").length;
  if (failed || blocked) {
    const notes = [failed ? `${failed} 次未成功` : "", blocked ? `${blocked} 次被审查拦截` : ""].filter(Boolean).join(" · ");
    const failure = tools.findLast((part) => (part.status === "failed" || part.status === "rejected") && part.errorSummary)?.errorSummary;
    return { state: "warning", steps, label: `已完成 · ${steps} 步 · ${notes}${failure ? `：${failure.slice(0, 100)}` : ""}` };
  }
  return { state: "completed", steps, label: `已完成 · ${steps} 步` };
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function formatStepDuration(ms: number): string {
  if (ms < 10_000) return `${Math.max(0.1, ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** The last few non-empty lines of live command output, as shown under a running step. */
export function outputTail(text: string, lines = 4): string {
  return text.split(/\r?\n/u).filter((line) => line.trim()).slice(-lines).join("\n");
}

export function partTool(part: HistoryPart): HistoryTool {
  return { id: part.callId!, name: part.toolName ?? "tool", status: part.status ?? "completed", startedAt: 0, updatedAt: 0,
    ...(visibleToolSubject(part.subject) ? { subject: visibleToolSubject(part.subject)! } : {}), ...(part.errorSummary ? { errorSummary: part.errorSummary } : {}) };
}

const INTERRUPTED = "Chili 的后台进程中途重启，这次处理被中断了。点「继续处理」可以接着做。";
const TOO_LONG = "内容超出了模型能处理的长度。";
const FAILURE_REASONS: Record<string, string> = {
  input_execution_interrupted: INTERRUPTED, session_reopened: INTERRUPTED, operation_interrupted: INTERRUPTED,
  max_turns: "已达到单次处理的步数上限。", tool_call_limit: "工具调用次数达到上限。", repeated_tool_call: "模型反复调用同一个工具，已自动停下。",
  fixed_input_exceeds_window: TOO_LONG, current_message_too_large: TOO_LONG, message_or_tool_result_budget: TOO_LONG,
  tool_schema_budget: TOO_LONG, source_fragment_budget: TOO_LONG, event_transport_limit: "单次输出太大，已停下。",
};

/** Runtime reason codes read as plain language; provider messages pass through unchanged. */
export function failureReasonText(reason: string): string {
  return FAILURE_REASONS[reason] ?? reason;
}

export function conversationStatusNote(events: readonly ChiliEvent[], sessionId: string | undefined, status: string | undefined, reason?: string): string | undefined {
  if (status === "failed") return reason ? `处理未完成：${failureReasonText(reason)}` : "处理未完成，可以继续发送消息。";
  if (status !== "running") return undefined;
  const compact = events.findLast((event) => event.sessionId === sessionId && ["turn.compaction_started", "turn.compaction_completed", "turn.compaction_failed"].includes(event.type));
  const turn = events.findLast((event) => event.sessionId === sessionId && event.type === "turn.started");
  return compact?.type === "turn.compaction_started" && (!turn || (turn.type === "turn.started" && turn.payload.turnId === compact.payload.turnId)) ? "正在整理上下文…" : undefined;
}

/** Keep explicitly loaded parts across live refreshes; refreshed parts win by ID. */
export function mergeHistoryParts(message: HistoryMessage, expanded?: HistoryMessage): HistoryMessage {
  if (!expanded) return message;
  const parts = new Map(expanded.parts.map((part) => [part.id, part]));
  for (const part of message.parts) parts.set(part.id, part);
  const { nextPartOffset: _next, ...rest } = message;
  const nextPartOffset = expanded.nextPartOffset ?? ((message.partCount ?? 0) > parts.size ? parts.size : undefined);
  return { ...rest, parts: [...parts.values()], ...(nextPartOffset !== undefined ? { nextPartOffset } : {}) };
}

export function visibleToolSubject(subject: string | undefined): string | undefined {
  return subject && !/^agent_[a-f\d]{16,}$/iu.test(subject) ? subject : undefined;
}

/** The parent agent reads as "主智能体"; delegated agents by their own name. */
export function agentSenderName(path: string): string {
  const name = path.split("/").filter(Boolean).at(-1);
  return !name || path === "/root" ? "主智能体" : name;
}

export type ProcessEntry = { kind: "part"; part: HistoryPart } | { kind: "reasoning"; id: string; parts: HistoryPart[] };

/**
 * Adjacent thinking reads as one disclosure, even across message boundaries.
 * Providers also store empty reasoning items that only carry model state; those show nothing.
 */
export function processEntries(messages: readonly HistoryMessage[]): Array<{ message: HistoryMessage; entries: ProcessEntry[] }> {
  let thinking: Extract<ProcessEntry, { kind: "reasoning" }> | undefined;
  return messages.map((message) => {
    const entries: ProcessEntry[] = [];
    for (const part of message.parts) {
      if (part.type !== "reasoning") { thinking = undefined; entries.push({ kind: "part", part }); continue; }
      if (!part.text.trim() && !part.hasMore) continue;
      if (thinking) thinking.parts.push(part);
      else { thinking = { kind: "reasoning", id: part.id, parts: [part] }; entries.push(thinking); }
    }
    return { message, entries };
  });
}

/** Code Mode hides the calls it makes; agent work inside it should still read as agent work. */
export function codeModeHeadline(children: readonly HistoryTool[]): { title: string; subject?: string } | undefined {
  for (const name of ["agent_spawn", "agent_send", "agent_wait"]) {
    const calls = children.filter((child) => child.name === name);
    if (!calls.length) continue;
    const subjects = [...new Set(calls.flatMap((call) => visibleToolSubject(call.subject) ?? []))];
    return { title: historyToolTitle(name), ...(subjects.length ? { subject: subjects.join("、") } : {}) };
  }
  return undefined;
}
