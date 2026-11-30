import { runtimeNoticeSummary, type ChiliEvent, type HistoryMessage, type HistoryPart, type HistoryTool, type RuntimeInputNotice } from "@chili/protocol";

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
/**
 * History pages refresh on a debounce, while the runtime projection updates on every stream
 * event. A still-streaming text or reasoning part shows the projection's newer text when it
 * extends what history already has, so replies grow smoothly instead of in page-sized steps.
 */
export function overlayLiveText(message: HistoryMessage, live: ((messageId: string, partId: string) => string | undefined) | undefined): HistoryMessage {
  if (!live) return message;
  let changed = false;
  const parts = message.parts.map((part) => {
    if ((part.type !== "text" && part.type !== "reasoning") || part.completion || part.hasMore || part.callId) return part;
    const text = live(message.id, part.id);
    if (text === undefined || text.length <= part.text.length || !text.startsWith(part.text)) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? { ...message, parts } : message;
}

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

const TOOL_TITLES: Record<string, string> = { read: "读取文件", read_file: "读取文件", read_image: "查看图片", glob: "查找文件", grep: "搜索内容", search: "搜索内容",
  write: "写入文件", write_file: "写入文件", edit: "修改文件", apply_patch: "修改文件", git_apply_patch: "修改文件", bash: "运行命令", exec_command: "运行命令",
  write_stdin: "查看命令进展", code_mode: "执行操作", present_file: "展示文件", web_search: "搜索资料", web_fetch: "读取网页",
  mcp_status: "查看 MCP 服务状态", mcp_resources_list: "查看 MCP 资源", mcp_resource_read: "读取 MCP 资源", request_user_input: "等待你的回复",
  agent_spawn: "安排子任务", agent_send: "补充子任务", agent_wait: "等待子任务", agent_list: "查看子任务", agent_stop: "停止子任务", agent_resume: "继续子任务",
  delegation_status: "查看分工设置", delegation_set: "调整分工设置", tool_search: "查找工具", process: "查看进程", activate_skill: "启用技能" };

export function historyToolTitle(name: string): string {
  return TOOL_TITLES[name] ?? name;
}

export function historyToolStatus(status: string): string {
  return ({ pending: "准备中", validating: "检查中", running: "执行中", waiting_for_approval: "等待审查", completed: "已完成", failed: "未成功", cancelled: "已停止", rejected: "审查拦截", interrupted: "已中断" } as Record<string, string>)[status] ?? status;
}

export type ProcessState = "running" | "completed" | "warning" | "stopped";
export interface ProcessOverview { state: ProcessState; steps: number; label: string }
export type FailureImpact = "none" | "recovered" | "impactful" | "blocked";
export interface FailureAssessment {
  impact: FailureImpact;
  /** Plain-language consequence for impactful failures (for example, unrolled-back edits). */
  consequence?: string;
}
export interface ProcessOverviewOptions {
  /** True when the enclosing round itself ended in failure rather than completing. */
  taskFailed?: boolean;
  /** Loaded nested calls for code_mode steps, keyed by parent callId. */
  codeModeChildren?: ReadonlyMap<string, readonly HistoryTool[]>;
}

/**
 * Fallback read-only builtin names for legacy history rows written before `readOnly`
 * was recorded on tool calls, or when only `code_mode`'s error summary is available.
 * When `HistoryTool.readOnly` is present, the runtime's value is authoritative.
 */
const LEGACY_READ_ONLY_TOOLS = new Set([
  "read", "read_image", "glob", "grep", "tool_search",
  "agent_wait", "agent_list", "delegation_status",
  "mcp_status", "mcp_resources_list", "mcp_resource_read",
  "activate_skill", "present_file", "request_user_input",
]);
const FILE_EDIT_TOOLS = new Set(["write", "edit", "apply_patch", "git_apply_patch"]);
const COMMAND_TOOLS = new Set(["bash", "process"]);

function isChildReadOnly(child: Pick<HistoryTool, "name" | "readOnly">): boolean {
  return child.readOnly !== undefined ? child.readOnly : LEGACY_READ_ONLY_TOOLS.has(child.name);
}

function parseCodeModeErrorCalls(errorSummary: string | undefined): Array<{ name: string; status: string }> {
  if (!errorSummary) return [];
  const marker = "Tool calls (earlier effects are not undone):";
  const index = errorSummary.indexOf(marker);
  if (index < 0) return [];
  const tail = errorSummary.slice(index + marker.length).split(/\r?\n/u)[0] ?? "";
  const calls: Array<{ name: string; status: string }> = [];
  for (const entry of tail.split(",")) {
    const match = /^\s*([^\s(]+)\s*\(([^)]+)\)\s*$/u.exec(entry);
    if (match) calls.push({ name: match[1]!, status: match[2]!.trim() });
  }
  return calls;
}

function codeModeFailureConsequence(errorSummary: string | undefined, children?: readonly HistoryTool[]): { impact?: "impactful" | "blocked"; consequence?: string } {
  if (children !== undefined) {
    const rejected = children.find((child) => child.status === "rejected" || child.denialKind === "review");
    const sandboxDenied = children.find((child) => child.denialKind === "sandbox");
    const succeeded = children.filter((child) => child.status === "completed");
    const editedFiles = new Set<string>();
    let unnamedEdits = 0;
    let commands = 0;
    let otherEffects = 0;
    for (const child of succeeded) {
      if (isChildReadOnly(child)) continue;
      if (FILE_EDIT_TOOLS.has(child.name)) {
        const subject = visibleToolSubject(child.subject);
        if (subject) editedFiles.add(subject); else unnamedEdits += 1;
      } else if (COMMAND_TOOLS.has(child.name)) {
        commands += 1;
      } else {
        otherEffects += 1;
      }
    }
    const editCount = editedFiles.size + unnamedEdits;
    if (editCount > 0) return { impact: "impactful", consequence: `这一步改了 ${editCount} 个文件后失败，改动未撤销` };
    if (commands > 0) return { impact: "impactful", consequence: `这一步执行了 ${commands} 条命令后失败，影响未撤销` };
    if (otherEffects > 0) return { impact: "impactful", consequence: "这一步已有外部操作生效后失败，改动未撤销" };
    if (rejected) return { impact: "blocked", consequence: rejected.errorSummary ? `子操作被审查拦截：${rejected.errorSummary}` : "子操作被审查拦截" };
    if (sandboxDenied) return { impact: "impactful", consequence: sandboxDenied.errorSummary ? `子操作被沙箱阻止：${sandboxDenied.errorSummary}` : "子操作被沙箱阻止" };
    return {};
  }
  const parsed = parseCodeModeErrorCalls(errorSummary);
  let editCount = 0;
  let commands = 0;
  let otherEffects = 0;
  for (const call of parsed) {
    if (call.status !== "ok" && call.status !== "completed") continue;
    if (LEGACY_READ_ONLY_TOOLS.has(call.name)) continue;
    if (FILE_EDIT_TOOLS.has(call.name)) editCount += 1;
    else if (COMMAND_TOOLS.has(call.name)) commands += 1;
    else otherEffects += 1;
  }
  if (editCount > 0) return { impact: "impactful", consequence: `这一步改了 ${editCount} 个文件后失败，改动未撤销` };
  if (commands > 0) return { impact: "impactful", consequence: `这一步执行了 ${commands} 条命令后失败，影响未撤销` };
  if (otherEffects > 0) return { impact: "impactful", consequence: "这一步已有外部操作生效后失败，改动未撤销" };
  return {};
}

/**
 * Separate procedural self-corrected failures (bad args, script typo, read-only retry)
 * from failures with user-visible consequences (unrolled-back side effects, structured
 * review/sandbox denials, unrecovered last step, or a round that failed overall).
 */
export function assessToolFailures(parts: readonly HistoryPart[], options: ProcessOverviewOptions = {}): Map<string, FailureAssessment> {
  const tools = parts.filter((part) => part.callId);
  const assessments = new Map<string, FailureAssessment>();
  const lastCompletedIndex = tools.findLastIndex((part) => part.status === "completed");
  tools.forEach((part, index) => {
    const callId = part.callId!;
    if (part.status === "rejected" || part.denialKind === "review") {
      assessments.set(callId, { impact: "blocked", ...(part.errorSummary ? { consequence: `拦截原因：${part.errorSummary}` } : {}) });
      return;
    }
    if (part.status !== "failed") {
      assessments.set(callId, { impact: "none" });
      return;
    }
    const children = part.toolName === "code_mode" ? options.codeModeChildren?.get(callId) : undefined;
    if (part.toolName === "code_mode") {
      const sideEffect = codeModeFailureConsequence(part.errorSummary, children);
      if (sideEffect.impact) {
        assessments.set(callId, { impact: sideEffect.impact, ...(sideEffect.consequence ? { consequence: sideEffect.consequence } : {}) });
        return;
      }
    }
    if (part.denialKind === "sandbox") {
      assessments.set(callId, { impact: "impactful" });
      return;
    }
    const hasLaterSuccess = lastCompletedIndex > index;
    if (options.taskFailed || !hasLaterSuccess) {
      assessments.set(callId, { impact: "impactful" });
      return;
    }
    assessments.set(callId, { impact: "recovered" });
  });
  return assessments;
}

/** One line describing a task's tool work: live while active, then a compact outcome with its duration. */
export function processOverview(parts: readonly HistoryPart[], active: boolean, duration?: string, options: ProcessOverviewOptions = {}): ProcessOverview {
  const tools = parts.filter((part) => part.callId);
  const steps = tools.length;
  const took = duration ? ` · ${duration}` : "";
  const current = tools.findLast((part) => part.status === "running" || part.status === "waiting_for_approval" || part.status === "pending" || part.status === "validating");
  if (active || current) {
    const subject = visibleToolSubject(current?.subject);
    const detail = current ? ` · ${historyToolTitle(current.toolName ?? "tool")}${subject ? ` ${subject}` : ""}` : "";
    return { state: "running", steps, label: steps ? `工作中 · ${steps} 步${detail}` : "正在思考…" };
  }
  if (!steps) return { state: "completed", steps, label: parts.some((part) => part.type === "compaction") ? "整理上下文" : "思考过程" };
  if (tools.at(-1)?.status === "cancelled") return { state: "stopped", steps, label: `已停止 · ${steps} 步${took}` };
  // A restart cut the work off; it neither completed nor failed on its own.
  if (tools.some((part) => part.status === "interrupted")) return { state: "stopped", steps, label: `已中断 · ${steps} 步${took}` };
  // Procedural errors that the model self-corrected stay quiet; only impactful failures or review blocks surface on the summary line.
  const assessments = assessToolFailures(parts, options);
  const impactful = tools.filter((part) => assessments.get(part.callId!)?.impact === "impactful");
  const blocked = tools.filter((part) => assessments.get(part.callId!)?.impact === "blocked");
  if (impactful.length || blocked.length) {
    const notes = [impactful.length ? `${impactful.length} 次未成功` : "", blocked.length ? `${blocked.length} 次被审查拦截` : ""].filter(Boolean).join(" · ");
    const latest = [...tools].reverse().find((part) => {
      const assessment = assessments.get(part.callId!);
      return (assessment?.impact === "impactful" || assessment?.impact === "blocked") && Boolean(assessment.consequence || part.errorSummary);
    });
    const assessment = latest ? assessments.get(latest.callId!) : undefined;
    const summaryText = assessment?.consequence?.replace(/^拦截原因：/u, "") ?? latest?.errorSummary;
    return { state: "warning", steps, label: `已完成 · ${steps} 步${took} · ${notes}${summaryText ? `：${summaryText.slice(0, 100)}` : ""}` };
  }
  return { state: "completed", steps, label: `已完成 · ${steps} 步${took}` };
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
    ...(visibleToolSubject(part.subject) ? { subject: visibleToolSubject(part.subject)! } : {}),
    ...(part.errorSummary ? { errorSummary: part.errorSummary } : {}),
    ...(part.readOnly !== undefined ? { readOnly: part.readOnly } : {}),
    ...(part.denialKind ? { denialKind: part.denialKind } : {}) };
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

export interface NoticeDisplay {
  title: string;
  subject?: string;
  status?: string;
  failed: boolean;
  detail?: { label: string; text: string; kind: "output" | "markdown" };
}

const AGENT_OUTCOMES: Record<string, string> = { completed: "已完成", failed: "未成功", cancelled: "已停止", interrupted: "已中断" };

/** What finished, for the person; the English template stays the model's context. */
export function noticeDisplay(notice: RuntimeInputNotice, text: string): NoticeDisplay {
  const summary = runtimeNoticeSummary(notice, text);
  if (summary.kind === "process") {
    const nonZero = summary.exitCode !== undefined && summary.exitCode !== 0;
    const title = summary.status === "failed" ? "后台命令运行失败"
      : summary.signal ? `后台命令被 ${summary.signal} 终止`
        : nonZero ? "后台命令已结束" : "后台命令已完成";
    const status = [nonZero ? `退出码 ${summary.exitCode}` : undefined,
      summary.durationMs !== undefined ? `用时 ${formatElapsed(summary.durationMs)}` : undefined].filter(Boolean).join(" · ");
    const output = summary.output ?? (summary.status === "failed" && summary.body ? summary.body : undefined);
    return {
      title, failed: summary.status === "failed" || nonZero,
      ...(summary.command ? { subject: summary.command } : {}),
      ...(status ? { status } : {}),
      ...(output ? { detail: { label: "查看输出", text: output, kind: "output" as const } } : {}),
    };
  }
  return {
    title: `子任务 ${agentSenderName(summary.agentPath ?? summary.agentId)} ${AGENT_OUTCOMES[summary.outcome] ?? summary.outcome}`,
    failed: summary.outcome === "failed",
    ...(summary.finalResponse ? { detail: { label: "查看回复", text: summary.finalResponse, kind: "markdown" as const } } : {}),
  };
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

export type TaskSegment =
  | { kind: "public"; key: string; message: HistoryMessage }
  | { kind: "process"; key: string; messages: HistoryMessage[] };

/**
 * Thinking, tool steps, and sub-agent completion notices between two replies form one process
 * group; any reply or user text starts the next one, so interim answers stay in reading order.
 */
export function taskSegments(messages: readonly HistoryMessage[]): TaskSegment[] {
  const segments: TaskSegment[] = [];
  let group: Extract<TaskSegment, { kind: "process" }> | undefined;
  for (const message of messages) {
    if (message.role === "user" && message.notice?.kind === "agent") {
      if (!group) { group = { kind: "process", key: `process:${message.id}`, messages: [] }; segments.push(group); }
      group.messages.push(message);
      continue;
    }
    let visible: HistoryPart[] = [];
    const flush = () => {
      if (!visible.length) return;
      segments.push({ kind: "public", key: `public:${message.id}:${visible[0]!.id}`, message: { ...message, parts: visible } });
      visible = [];
      group = undefined;
    };
    for (const part of message.parts) {
      if (!isProcessPart(part)) {
        // Providers sometimes store empty text between tool calls; it should not split a group.
        if (part.type !== "text" || part.text.trim() || part.hasMore || part.completion) visible.push(part);
        continue;
      }
      flush();
      if (!group) { group = { kind: "process", key: `process:${part.id}`, messages: [] }; segments.push(group); }
      const last = group.messages.at(-1);
      if (last?.id === message.id) last.parts.push(part);
      else group.messages.push({ ...message, parts: [part] });
    }
    flush();
    if (!message.parts.length && message.nextPartOffset !== undefined) segments.push({ kind: "public", key: `public:${message.id}`, message });
  }
  return segments;
}

export type StepCategory = "think" | "read" | "search" | "edit" | "command" | "web" | "agent" | "other";

const TOOL_CATEGORIES: Record<string, StepCategory> = {
  read: "read", read_file: "read", read_image: "read", mcp_resource_read: "read",
  glob: "search", grep: "search", search: "search", tool_search: "search",
  write: "edit", write_file: "edit", edit: "edit", apply_patch: "edit", git_apply_patch: "edit",
  bash: "command", exec_command: "command", write_stdin: "command", process: "command",
  web_search: "web", web_fetch: "web",
  agent_spawn: "agent", agent_send: "agent", agent_wait: "agent", agent_list: "agent", agent_stop: "agent", agent_resume: "agent",
};

export function stepCategory(part: Pick<HistoryPart, "type" | "toolName">): StepCategory {
  if (part.type === "reasoning") return "think";
  return TOOL_CATEGORIES[part.toolName ?? ""] ?? "other";
}

const CATEGORY_PHRASES: Record<Exclude<StepCategory, "think">, (count: number) => string> = {
  read: (count) => `读取了 ${count} 个文件`, search: (count) => `搜索了 ${count} 次`, edit: (count) => `修改了 ${count} 个文件`,
  command: (count) => `执行了 ${count} 条命令`, web: (count) => `查阅了 ${count} 个网页`, agent: (count) => `协调了 ${count} 次子任务`,
  other: (count) => `调用了 ${count} 次工具`,
};

const PASSIVE_AGENT_TOOLS = new Set(["agent_wait", "agent_list"]);

/** A finished group reads as what it did, in order of first appearance: 读取了 2 个文件，执行了 3 条命令。 */
export function processGroupSummary(parts: readonly HistoryPart[]): string {
  const counts = new Map<Exclude<StepCategory, "think">, { calls: number; files: Set<string>; unnamed: number }>();
  const hasNonPollingTools = parts.some((part) => part.callId && !PASSIVE_AGENT_TOOLS.has(part.toolName ?? ""));
  for (const part of parts) {
    if (!part.callId) continue;
    if (hasNonPollingTools && PASSIVE_AGENT_TOOLS.has(part.toolName ?? "")) continue;
    const category = stepCategory(part) as Exclude<StepCategory, "think">;
    const entry = counts.get(category) ?? { calls: 0, files: new Set<string>(), unnamed: 0 };
    entry.calls += 1;
    const subject = visibleToolSubject(part.subject);
    if (subject) entry.files.add(subject); else entry.unnamed += 1;
    counts.set(category, entry);
  }
  if (!counts.size) return parts.some((part) => part.type === "compaction") ? "整理上下文" : "思考过程";
  // Reading or editing one file twice is still one file.
  const phrases = [...counts].map(([category, entry]) => CATEGORY_PHRASES[category](
    category === "read" || category === "edit" ? entry.files.size + entry.unnamed : entry.calls));
  return phrases.length > 3 ? `${phrases.slice(0, 3).join("，")}等` : phrases.join("，");
}

const ACTIVE_TOOL_STATUSES = new Set(["running", "pending", "validating", "waiting_for_approval"]);

/** The single live line for the group being worked on: the current tool, else a quiet thinking state. */
export function processActivity(parts: readonly HistoryPart[]): string {
  const current = parts.findLast((part) => part.callId && ACTIVE_TOOL_STATUSES.has(part.status ?? ""));
  if (current) {
    const name = current.toolName ?? "tool";
    const title = historyToolTitle(name);
    const subject = visibleToolSubject(current.subject);
    if (current.status === "validating" || current.status === "waiting_for_approval") return `审查中 · ${title}${subject ? ` ${subject}` : ""}`;
    const action = TOOL_TITLES[name] ? `正在${title}` : `正在调用 ${title}`;
    return subject ? `${action} · ${subject}` : action;
  }
  return "正在思考…";
}

/** One plain line of thinking: the first line as a preview, or the latest line while it streams. */
export function reasoningSnippet(text: string, which: "first" | "last" = "first"): string | undefined {
  const lines = text.split(/\r?\n/u).map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/u, "").replace(/\*\*|__|`/gu, "").trim()).filter(Boolean);
  const line = which === "first" ? lines[0] : lines.at(-1);
  return line ? line.slice(0, 160) : undefined;
}

/** Clock time for today, with the date otherwise. */
export function messageTime(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp);
  const today = new Date(now);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (date.toDateString() === today.toDateString()) return clock;
  const day = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === today.getFullYear() ? `${day} ${clock}` : `${date.getFullYear()}年${day} ${clock}`;
}
