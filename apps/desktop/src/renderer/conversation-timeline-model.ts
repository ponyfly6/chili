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

/** A failure the person should see without opening the work log. */
export interface WorkAlert { callId: string; kind: "failed" | "blocked"; title: string; text?: string }

const MAX_WORK_ALERTS = 3;

/**
 * Only review blocks and failures nothing recovered from leave the work log. Self-corrected
 * errors stay inside it, and a failure in a running task may still be retried, so it waits.
 */
export function workAlerts(parts: readonly HistoryPart[], active: boolean, options: ProcessOverviewOptions = {}): WorkAlert[] {
  const assessments = assessToolFailures(parts, options);
  return parts.flatMap((part): WorkAlert[] => {
    const assessment = part.callId ? assessments.get(part.callId) : undefined;
    const blocked = assessment?.impact === "blocked";
    if (!blocked && (assessment?.impact !== "impactful" || active)) return [];
    const subject = visibleToolSubject(part.subject);
    const text = assessment?.consequence?.replace(/^拦截原因：/u, "") ?? part.errorSummary;
    return [{ callId: part.callId!, kind: blocked ? "blocked" : "failed",
      title: `${blocked ? "审查拦截" : "未成功"} · ${historyToolTitle(part.toolName ?? "tool")}${subject ? ` ${subject}` : ""}`,
      ...(text ? { text: text.slice(0, 160) } : {}) }];
  }).slice(-MAX_WORK_ALERTS);
}

/** A finished work log is one quiet line: how long it worked, and whether it was cut short. */
export function workDoneLabel(parts: readonly HistoryPart[], duration?: string): string {
  const tools = parts.filter((part) => part.callId);
  const worked = duration ? `已工作 ${duration}` : undefined;
  const ending = tools.at(-1)?.status === "cancelled" ? "已停止"
    // A restart cut the work off; it neither completed nor failed on its own.
    : tools.some((part) => part.status === "interrupted") ? "已中断" : undefined;
  return [ending, worked].filter(Boolean).join(" · ") || "工作过程";
}

const CJK = /[\u3400-\u9fff]/u;

/**
 * The single live line of a running work log: the latest progress note when it reads as a
 * Chinese stage description, else the current action, never a raw command.
 */
export function workLiveLine(parts: readonly HistoryPart[], state: { waiting?: boolean; answering?: boolean } = {}): string {
  if (state.waiting) return "等待你的批准";
  if (state.answering) return "正在整理回答…";
  const note = parts.findLast((part) => part.type === "text" && !isProcessPart(part) && part.text.trim());
  const line = note ? reasoningSnippet(note.text) : undefined;
  if (line && CJK.test(line)) return line;
  const current = parts.findLast((part) => part.callId && ACTIVE_TOOL_STATUSES.has(part.status ?? ""));
  if (current) return TOOL_TITLES[current.toolName ?? ""] ? `正在${historyToolTitle(current.toolName!)}…` : "正在调用工具…";
  return "正在思考…";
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

export type TaskBlock =
  | { kind: "public"; key: string; message: HistoryMessage }
  | { kind: "work"; key: string; messages: HistoryMessage[] };

/** Typed by the person, as opposed to background-work notices and messages from other agents. */
function isPersonMessage(message: HistoryMessage): boolean {
  return message.role === "user" && !message.notice && !message.senderAgentPath;
}

/** While a task runs, trailing text leaves the work log once it reads as an answer, not as a one-line progress note. */
function readsAsAnswer(parts: readonly HistoryPart[]): boolean {
  const text = parts.map((part) => part.text).join("\n").trim();
  return parts.some((part) => part.phase === "final_answer" || part.hasMore) || text.includes("\n") || text.length > 120;
}

/**
 * Everything a task did between two things the person typed — thinking, tools, sub-agent
 * notices and progress notes — is one work log; only the reply after the last step stays in
 * the conversation. A running task always has a work log, so its live line has a home.
 */
export function taskBlocks(messages: readonly HistoryMessage[], active = false): TaskBlock[] {
  const blocks: TaskBlock[] = [];
  let span: HistoryMessage[] = [];
  let anchor = "start";
  for (const message of messages) {
    if (!isPersonMessage(message)) { span.push(message); continue; }
    blocks.push(...spanBlocks(span, false, anchor));
    span = [];
    anchor = message.id;
    if (message.parts.length || message.nextPartOffset !== undefined) blocks.push({ kind: "public", key: `public:${message.id}`, message });
  }
  blocks.push(...spanBlocks(span, active, anchor));
  return blocks;
}

function spanBlocks(span: readonly HistoryMessage[], live: boolean, anchor: string): TaskBlock[] {
  const entries: Array<{ message: HistoryMessage; part?: HistoryPart }> = [];
  const unloaded: HistoryMessage[] = [];
  for (const message of span) {
    // Notices and messages from other agents are work as a whole.
    if (message.role === "user") { entries.push({ message }); continue; }
    if (!message.parts.length && message.nextPartOffset !== undefined) unloaded.push(message);
    for (const part of message.parts) {
      // Providers sometimes store empty text between tool calls; it is not a reply.
      if (part.type === "text" && !part.text.trim() && !part.hasMore && !part.completion) continue;
      entries.push({ message, part });
    }
  }
  const lastWork = entries.findLastIndex((entry) => !entry.part || isProcessPart(entry.part));
  let answer = entries.slice(lastWork + 1);
  if (live && !readsAsAnswer(answer.map((entry) => entry.part!))) answer = [];
  const work = entries.slice(0, entries.length - answer.length);
  const blocks: TaskBlock[] = [];
  if (work.length || live) blocks.push({ kind: "work", key: `work:${anchor}`, messages: byMessage(work) });
  for (const message of byMessage(answer)) blocks.push({ kind: "public", key: `public:${message.id}:${message.parts[0]!.id}`, message });
  for (const message of unloaded) blocks.push({ kind: "public", key: `public:${message.id}`, message });
  return blocks;
}

/** Consecutive parts of one message read as that message; whole-message entries stay whole. */
function byMessage(entries: ReadonlyArray<{ message: HistoryMessage; part?: HistoryPart }>): HistoryMessage[] {
  const messages: HistoryMessage[] = [];
  for (const { message, part } of entries) {
    const last = messages.at(-1);
    if (!part) messages.push(message);
    else if (last?.id === message.id && last.role !== "user") last.parts.push(part);
    else messages.push({ ...message, parts: [part] });
  }
  return messages;
}

export type WorkItem =
  | { kind: "note"; key: string; message: HistoryMessage; parts: HistoryPart[] }
  | { kind: "thinking"; key: string; parts: HistoryPart[] }
  | { kind: "tool"; key: string; part: HistoryPart }
  | { kind: "tools"; key: string; category: "read" | "search"; parts: HistoryPart[] }
  | { kind: "message"; key: string; message: HistoryMessage }
  | { kind: "part"; key: string; part: HistoryPart };

/**
 * The opened work log, in reading order. Adjacent thinking is one row (empty provider reasoning
 * shows nothing), and runs of finished reads or searches fold into one line.
 */
export function workItems(messages: readonly HistoryMessage[]): WorkItem[] {
  const items: WorkItem[] = [];
  for (const message of messages) {
    if (message.role === "user") { items.push({ kind: "message", key: message.id, message }); continue; }
    for (const part of message.parts) {
      const last = items.at(-1);
      if (part.type === "reasoning") {
        if (!part.text.trim() && !part.hasMore) continue;
        if (last?.kind === "thinking") last.parts.push(part);
        else items.push({ kind: "thinking", key: part.id, parts: [part] });
      } else if (part.callId) {
        const category = stepCategory(part);
        const foldable = (category === "read" || category === "search") && part.status === "completed";
        if (foldable && last?.kind === "tools" && last.category === category) last.parts.push(part);
        else if (foldable && last?.kind === "tool" && last.part.status === "completed" && stepCategory(last.part) === category) {
          items[items.length - 1] = { kind: "tools", key: last.key, category, parts: [last.part, part] };
        } else items.push({ kind: "tool", key: part.id, part });
      } else if (!isProcessPart(part)) {
        if (last?.kind === "note" && last.message.id === message.id) last.parts.push(part);
        else items.push({ kind: "note", key: part.id, message, parts: [part] });
      } else items.push({ kind: "part", key: part.id, part });
    }
  }
  return items;
}

/** "思考 · 6 秒" when every part of the run knows how long it took; just "思考" otherwise. */
export function thinkingLabel(parts: readonly HistoryPart[]): string {
  if (!parts.length || parts.some((part) => part.durationMs === undefined)) return "思考";
  return `思考 · ${formatElapsed(parts.reduce((total, part) => total + part.durationMs!, 0))}`;
}

/** The files (or queries) of a folded run, each once: 读取 3 个文件. */
export function toolRunLabel(category: "read" | "search", parts: readonly HistoryPart[]): { title: string; subjects: string[] } {
  const subjects = [...new Set(parts.flatMap((part) => visibleToolSubject(part.subject) ?? []))];
  const unnamed = parts.filter((part) => !visibleToolSubject(part.subject)).length;
  return { title: category === "read" ? `读取 ${subjects.length + unnamed} 个文件` : `搜索 ${parts.length} 次`, subjects };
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

const ACTIVE_TOOL_STATUSES = new Set(["running", "pending", "validating", "waiting_for_approval"]);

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
