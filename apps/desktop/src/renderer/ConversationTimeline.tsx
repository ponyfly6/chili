import { useVisibleClock } from "./visible-clock.js";
import { Fragment, useEffect, useLayoutEffect, useMemo, useState, useRef, useSyncExternalStore, type ReactNode } from "react";
import { agentInputBody, type AgentPath, type ConversationOutline, type HistoryContent, type HistoryMessage, type HistoryPart, type HistoryTool, type RuntimeInputNotice, type RuntimeInputQueue, type RuntimeSessionInput, type RuntimeSessionStatus } from "@chili/protocol";
import type { ControlTransport } from "./transport.js";
import { historyKey, initialHistoryState, MessageHistory, pendingHistory, rememberedHistory, rememberHistory } from "./message-history.js";
import { TimelineViewport, useTimelineScroll } from "./TimelineViewport.js";
import { ConversationRail } from "./ConversationRail.js";
import { ConversationFind } from "./ConversationFind.js";
import { mergeRailTurns, railTurnsFromTasks } from "./conversation-rail-model.js";
import { MarkdownText } from "./App.js";
import { DeliveryCard } from "./DeliveryCard.js";
import { localResultPath } from "./result-model.js";
import { agentSenderName, agentsByTask, overlayLiveText, assessToolFailures, codeModeHeadline, mergeHistoryParts, conversationTasks, formatElapsed, historyToolStatus, historyToolTitle, messageTime, noticeDisplay, outputTail, partTool,
  processEntries, stepCategory, taskBlocks, thinkingLabel, toolRunLabel, workAlerts, workDoneLabel, workItems, workLiveLine,
  type ConversationTask, type FailureAssessment, type ProcessEntry, type StepCategory, type TaskBlock, type WorkAlert } from "./conversation-timeline-model.js";
import "./conversation-timeline.css";
import { submissionOutbox } from "./submission-outbox.js";
import { agentChipSummary, type AgentChip } from "./progress-model.js";
import { QuoteSelection } from "./QuoteSelection.js";
import { CORRECTION_BUTTON_LABEL, correctionMessage, type ToolCorrectionStatus } from "./tool-correction-model.js";
import type { QuoteSource } from "./composer-quotes.js";
import { writeClipboard } from "./clipboard.js";

/** Live runtime detail for a tool call that the stored history does not carry. */
export interface LiveToolState {
  output?: string;
  durationMs?: number;
  /** Present when the person may approve a model-denied action once (design §6.2). */
  correction?: { status: ToolCorrectionStatus; correct(): void };
}

interface HistoryProps { transport: ControlTransport; sessionId: string; targetSessionId?: string; revision?: unknown; workspace?: string | undefined; onOpenResult?: ((path: string) => void) | undefined; deliveryOwners?: ReadonlyMap<string, string>;
  inputQueue?: RuntimeInputQueue | undefined; statusNote?: string | undefined; onOpenAgents?: (() => void) | undefined; agents?: readonly AgentChip[] | undefined; projectId?: string | undefined;
  /** Selected text in a finished reply or its reasoning can be quoted into the composer. */
  onQuote?: ((text: string, source: QuoteSource) => void) | undefined;
  status?: RuntimeSessionStatus | "unknown" | undefined;
  liveTool?: ((callId: string) => LiveToolState | undefined) | undefined;
  /** Changes after each debounced history refresh, unlike the per-event snapshot revision. */
  refreshed?: unknown;
  /** A summary card shown at the end of the task that produced the given turn. */
  changeCard?: { turnId: string; node: ReactNode } | undefined;
  /** Open each task's work log by default (a debugging aid); otherwise it is one quiet line. */
  expandWork?: boolean | undefined;
  /** Newer text for a still-streaming part, from the live runtime projection. */
  livePartText?: ((messageId: string, partId: string) => string | undefined) | undefined; }

/** The parent remounts this component on project/session changes. */
export function ConversationTimeline(props: HistoryProps) {
  const { transport, sessionId, targetSessionId, revision } = props;
  const cacheKey = historyKey(props.projectId ?? props.workspace, sessionId, targetSessionId);
  // A remembered history paints in the first frame; a task never seen before starts as loading,
  // not as an empty conversation.
  // A task opened without a remembered history fades its first page in rather than popping in.
  const [coldStart] = useState(() => !rememberedHistory(cacheKey));
  const [state, setState] = useState(() => initialHistoryState(rememberedHistory(cacheKey)));
  const readerRef = useRef(transport);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previousRevision = useRef(revision);
  const quoteRootRef = useRef<HTMLDivElement>(null);
  readerRef.current = transport;
  const historyRef = useRef<MessageHistory | undefined>(undefined);
  useEffect(() => {
    const history = new MessageHistory((beforeMessageId, throughMessageId) => readerRef.current.conversationPage!({ sessionId,
      ...(targetSessionId ? { targetSessionId } : {}), ...(beforeMessageId ? { beforeMessageId } : {}), ...(throughMessageId ? { throughMessageId } : {}) }), (next) => {
      setState(next);
      if (!next.loading && !next.error) rememberHistory(cacheKey, next);
    }, rememberedHistory(cacheKey));
    historyRef.current = history;
    // Opened while a hover prefetch is still reading: show that page as soon as it lands, then refresh.
    const prefetch = rememberedHistory(cacheKey) ? undefined : pendingHistory(cacheKey);
    if (prefetch) {
      void prefetch.then(() => {
        const known = rememberedHistory(cacheKey);
        if (known) history.adopt(known);
        void history.refresh();
      });
    } else void history.refresh();
    return () => { history.dispose(); clearTimeout(refreshTimer.current); refreshTimer.current = undefined; };
    // The cache key only changes with the session, and the parent remounts on session changes.
  }, [sessionId, targetSessionId]);
  useEffect(() => {
    // Mounting already reads the latest page; read again only after the runtime reports a change.
    if (Object.is(previousRevision.current, revision)) return;
    previousRevision.current = revision;
    if (refreshTimer.current !== undefined) return;
    refreshTimer.current = setTimeout(() => { refreshTimer.current = undefined; void historyRef.current?.refresh(); }, 250);
  }, [revision]);
  const [expanded, setExpanded] = useState<Record<string, HistoryMessage>>({});
  const [partLoads, setPartLoads] = useState<Record<string, { loading?: boolean; error?: string }>>({});
  const messages = state.messages.map((message) => overlayLiveText(mergeHistoryParts(message, expanded[message.id]), props.livePartText));
  async function loadParts(message: HistoryMessage) {
    if (message.nextPartOffset === undefined || partLoads[message.id]?.loading) return;
    setPartLoads((previous) => ({ ...previous, [message.id]: { loading: true } }));
    try {
      const page = await transport.historyMessage!({ sessionId, ...(targetSessionId ? { targetSessionId } : {}), messageId: message.id, partOffset: message.nextPartOffset });
      setExpanded((previous) => ({ ...previous, [message.id]: { ...page, parts: [...message.parts, ...page.parts] } }));
      setPartLoads((previous) => ({ ...previous, [message.id]: {} }));
    } catch (cause) {
      setPartLoads((previous) => ({ ...previous, [message.id]: { error: cause instanceof Error ? cause.message : "读取失败" } }));
    }
  }
  const busy = props.status === "running" || props.status === "cancelling" || props.status === "waiting_for_approval";
  const tasks = conversationTasks(messages);
  const outline = useConversationOutline(transport, sessionId, targetSessionId, tasks.length, tasks.at(-1)?.id, busy);
  const railTurns = useMemo(() => mergeRailTurns(outline, railTurnsFromTasks(tasks)),
    // Tasks are rebuilt every render; the rail only changes with turns, their latest reply, or the outline.
    [outline, railSignature(tasks)]);
  const taskAgents = agentsByTask(props.agents ?? [], tasks);
  const visibleMessages = tasks.flatMap((task) => task.messages);
  const deliveryOwners = new Map<string, string>();
  for (const message of visibleMessages) for (const part of message.parts) {
    const delivery = partDelivery(part, props.workspace);
    if (delivery) deliveryOwners.set(delivery.path, part.id);
  }
  const content = <>
    {state.before ? <button className="secondary history-load" disabled={state.loading} onClick={() => void historyRef.current?.older()}>加载更早的消息</button> : null}
    {!state.hasPage && !state.error ? <p className="timeline-loading" role="status">正在读取消息…</p> : null}
    {state.error ? <p role="alert">{state.error} <button onClick={() => void historyRef.current?.refresh()}>重试</button></p> : null}
    {tasks.map((task, index) => <TaskHistory key={task.id} task={task} {...props} agents={taskAgents[index]} refreshed={state} active={busy && index === tasks.length - 1}
      latest={index === tasks.length - 1} deliveryOwners={deliveryOwners} loadParts={loadParts} partLoads={partLoads} />)}
    {props.status === "waiting_for_approval" ? <div className="task-timer" role="status">等待审批</div> : null}
    {props.statusNote ? <p className="conversation-status-note" role="status">{props.statusNote}</p> : null}
    {(props.inputQueue?.items ?? []).filter((input) => !input.readAt && input.state !== "settled"
      && !(input.notice?.kind === "agent" && props.agents?.length)
      && !visibleMessages.some((message) => message.inputId === input.inputId))
      .sort((a, b) => a.sequence - b.sequence).map((input) => <PendingMessage key={input.inputId} input={input} {...props} onChange={() => { void historyRef.current?.refresh(); }} />)}
    {!targetSessionId ? <UnconfirmedMessages {...props} messages={state.messages} /> : null}
    {state.hasPage && !state.error && state.messages.length === 0 && !props.inputQueue?.items.length ? <p className="empty-copy">暂无消息</p> : null}
  </>;
  const rail = <>
    <ConversationRail turns={railTurns} loadThrough={(messageId) => historyRef.current?.through(messageId) ?? Promise.resolve()} />
    {/* One find bar per window: the main conversation owns ⌘F, agent transcripts do not. */}
    {!targetSessionId ? <ConversationFind /> : null}
  </>;
  return <TimelineViewport scopeKey={`${sessionId}:${targetSessionId ?? "root"}`} firstItemKey={state.messages[0]?.id} overlay={rail} onReachTop={state.before && !state.loading && !state.error ? () => { void historyRef.current?.older(); } : undefined}>
    <div className={`conversation-quote-scope${coldStart && state.messages.length ? " timeline-enter" : ""}`} ref={quoteRootRef}>{content}</div>
    {props.onQuote ? <QuoteSelection rootRef={quoteRootRef} onQuote={props.onQuote} /> : null}
  </TimelineViewport>;
}

/** Changes when a turn is added or its latest reply grows, which is all the rail shows. */
function railSignature(tasks: readonly ConversationTask[]): string {
  return tasks.map((task) => {
    const last = task.messages.at(-1);
    return `${task.id}:${last?.id ?? ""}:${last?.parts.reduce((length, part) => length + part.text.length, 0) ?? 0}`;
  }).join("|");
}

/** The runtime's list of every turn, refreshed when turns are added or a task settles. */
function useConversationOutline(transport: ControlTransport, sessionId: string, targetSessionId: string | undefined,
  turnCount: number, latestTurn: string | undefined, busy: boolean): ConversationOutline | undefined {
  const [outline, setOutline] = useState<ConversationOutline>();
  useEffect(() => {
    if (!transport.conversationOutline) return;
    let active = true;
    const timer = setTimeout(() => {
      transport.conversationOutline!({ sessionId, ...(targetSessionId ? { targetSessionId } : {}) })
        .then((next) => { if (active) setOutline(next); }, () => undefined);
    }, 400);
    return () => { active = false; clearTimeout(timer); };
  }, [transport, sessionId, targetSessionId, turnCount, latestTurn, busy]);
  return outline;
}

const VISIBLE_AGENT_CHIPS = 2;

/** Delegated agents stay on one compact row, and open the progress panel on click. */
function AgentStrip({ agents, onOpen }: { agents: readonly AgentChip[]; onOpen: () => void }) {
  const summary = agentChipSummary(agents);
  if (!summary) return null;
  const hidden = agents.length - VISIBLE_AGENT_CHIPS;
  return <button type="button" className="conversation-agents" onClick={onOpen}>
    <StepIcon category="agent" />
    <span className="conversation-agents-summary">{summary}</span>
    <span className="conversation-agents-list">{agents.slice(0, VISIBLE_AGENT_CHIPS).map((agent) =>
      <span key={agent.id} className={`agent-chip agent-chip-${agent.tone}`} title={`${agent.name} · ${agent.label}`}>
        <span className="agent-chip-indicator" aria-hidden="true">{agent.tone === "done" ? "✓" : agent.tone === "warning" ? "!" : null}</span>
        {/* The name is its own element so its text is exactly the agent name and it can ellipsize. */}
        <span className="agent-chip-name">{agent.name}</span>
      </span>)}
      {hidden > 0 ? <span className="agent-chip agent-chip-overflow">+{hidden}</span> : null}</span>
    <span className="conversation-agents-open" aria-hidden="true">›</span>
  </button>;
}

function UnconfirmedMessages({ messages, ...props }: HistoryProps & { messages: readonly HistoryMessage[] }) {
  const outbox = submissionOutbox();
  const entries = useSyncExternalStore(outbox.subscribe, outbox.snapshot, outbox.snapshot);
  const [error, setError] = useState<string>();
  const known = new Set([...messages.flatMap((message) => message.submissionId ? [message.submissionId] : []), ...(props.inputQueue?.items.map((input) => input.submissionId) ?? [])]);
  useEffect(() => {
    for (const entry of entries) if (entry.state !== "confirmed" && entry.projectId === props.projectId && entry.sessionId === props.sessionId && known.has(entry.submissionId)) outbox.confirm(entry.submissionId);
  }, [entries, props.projectId, props.sessionId, props.inputQueue, messages, outbox]);
  return <>{entries.filter((entry) => entry.state !== "confirmed" && entry.projectId === props.projectId && entry.sessionId === props.sessionId && !known.has(entry.submissionId)).map((entry) =>
    <article key={entry.submissionId} className="timeline-item message message-user pending-message"><div className="message-content">
      <div className="message-body"><MarkdownText text={entry.text} /></div>
      <div className="message-receipt">{entry.state === "sending" ? "正在发送…" : entry.imageDigest ? "图片送达尚未确认，可在输入框中用相同附件重试。" : <>送达尚未确认 <button onClick={() => {
        setError(undefined); void props.transport.send(props.sessionId, entry.text, entry.mode).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "发送未成功"));
      }}>重试</button></>}</div>
    </div></article>)}{error ? <p role="alert">{error}</p> : null}</>;
}

type PartLoads = Record<string, { loading?: boolean; error?: string }>;

function TaskHistory({ task, active, latest, loadParts, partLoads, ...props }: HistoryProps & { task: ConversationTask; active: boolean; latest: boolean;
  loadParts: (message: HistoryMessage) => Promise<void>; partLoads: PartLoads }) {
  const blocks = taskBlocks(task.messages, active);
  const firstWork = blocks.findIndex((block) => block.kind === "work");
  const lastWork = blocks.findLastIndex((block) => block.kind === "work");
  const finalReply = active ? -1 : blocks.findLastIndex((block) => block.kind === "public" && block.message.role === "assistant");
  const workParts = blocks.flatMap((block) => block.kind === "work" ? block.messages.flatMap((message) => message.parts) : []);
  const taskFailed = (latest && props.status === "failed") || task.messages.some((message) => message.parts.some((part) => part.completion === "failed"));
  const codeModeChildren = useTaskCodeModeChildren(props, workParts);
  const failureAssessments = assessToolFailures(workParts, { taskFailed, codeModeChildren });
  const startedAt = task.messages[0]?.workStartedAt ?? task.messages[0]?.createdAt;
  // Settlement time when the runtime knows it; older history falls back to the last message.
  const finishedAt = task.messages.findLast((message) => message.workEndedAt !== undefined)?.workEndedAt ?? task.messages.at(-1)?.createdAt;
  // A work log lasts until whatever follows it; the last one until the task settled.
  const durationOf = (index: number): string | undefined => {
    if (active && index === lastWork) return undefined;
    const block = blocks[index]!;
    const start = index === firstWork ? startedAt : block.kind === "work" ? block.messages[0]?.createdAt : undefined;
    const end = blocks.slice(index + 1).find((next) => next.kind === "work" || isPersonBlock(next));
    const until = end ? (end.kind === "work" ? end.messages[0]?.createdAt : end.message.createdAt) : finishedAt;
    return start !== undefined && until !== undefined && until > start ? formatElapsed(until - start) : undefined;
  };
  // Per-message extras (part paging, deliveries) follow the last block that shows the message.
  const lastBlockOf = new Map<string, number>();
  blocks.forEach((block, index) => { for (const message of block.kind === "public" ? [block.message] : block.messages) lastBlockOf.set(message.id, index); });
  const agentStrip = props.agents?.length && props.onOpenAgents ? <AgentStrip agents={props.agents} onOpen={props.onOpenAgents} /> : null;
  const waiting = active && props.status === "waiting_for_approval";
  const answering = active && blocks.at(-1)?.kind === "public" && (blocks.at(-1) as Extract<TaskBlock, { kind: "public" }>).message.role === "assistant";
  return <section className={`conversation-task${latest ? " is-latest" : ""}`} data-waiting-for-approval={waiting || undefined} data-work-id={task.id}>
    {blocks.map((block, index) => <Fragment key={block.key}>
      {block.kind === "public"
        ? <HistoryMessageView message={block.message} {...props}
          actions={index === finalReply || isPersonBlock(block)}
          quotable={block.message.role === "assistant" && (!active || settledText(block.message.parts))} />
        : <WorkLog messages={block.messages} {...props} live={active && index === lastWork} waiting={waiting} answering={answering}
          startedAt={startedAt} duration={durationOf(index)} agentStrip={index === firstWork ? agentStrip : null}
          failureAssessments={failureAssessments} codeModeChildren={codeModeChildren} taskFailed={taskFailed} />}
      {task.messages.filter((message) => lastBlockOf.get(message.id) === index).map((message) =>
        <MessageExtras key={`extras:${message.id}`} message={message} loadParts={loadParts} partLoads={partLoads} {...props} />)}
    </Fragment>)}
    {firstWork < 0 ? agentStrip : null}
    {!active && props.changeCard && task.messages.some((message) => message.turnId === props.changeCard!.turnId) ? props.changeCard.node : null}
  </section>;
}

function isPersonBlock(block: TaskBlock): boolean {
  return block.kind === "public" && block.message.role === "user" && !block.message.senderAgentPath && !block.message.notice;
}

function MessageExtras({ message, loadParts, partLoads, ...props }: HistoryProps & { message: HistoryMessage;
  loadParts: (message: HistoryMessage) => Promise<void>; partLoads: PartLoads }) {
  return <>
    {message.nextPartOffset !== undefined ? <button className="secondary history-load" disabled={partLoads[message.id]?.loading} onClick={() => void loadParts(message)}>加载消息中的更多内容</button> : null}
    {partLoads[message.id]?.error ? <p role="alert">{partLoads[message.id]?.error}</p> : null}
    {message.parts.map((part) => {
      const delivery = partDelivery(part, props.workspace);
      return delivery && props.onOpenResult && props.deliveryOwners?.get(delivery.path) === part.id ? <DeliveryCard key={part.id} result={{ id: delivery.path, path: delivery.path, label: delivery.title ?? delivery.path,
        ...(delivery.description ? { description: delivery.description } : {}), source: "tool", messageId: part.callId!, updatedAt: 0 }} onOpen={props.onOpenResult} /> : null;
    })}
  </>;
}

/**
 * A task's whole working process is one quiet line: what it is doing and for how long while it
 * runs, "已工作 X ›" afterwards. It opens in place into the full log; the opened header sticks to
 * the top, and toggling keeps it where the reader's eye is. Only review blocks and failures that
 * nothing recovered from stay visible outside it.
 */
export function WorkLog({ messages, live, waiting, answering, startedAt, duration, agentStrip, failureAssessments, codeModeChildren, taskFailed, ...props }: HistoryProps & {
  messages: readonly HistoryMessage[]; live: boolean; waiting: boolean; answering: boolean; startedAt: number | undefined; duration: string | undefined;
  agentStrip: ReactNode; failureAssessments: ReadonlyMap<string, FailureAssessment>; codeModeChildren: ReadonlyMap<string, readonly HistoryTool[]>; taskFailed: boolean }) {
  const [toggled, setToggled] = useState<boolean>();
  const open = toggled ?? Boolean(props.expandWork);
  const header = useRef<HTMLButtonElement>(null);
  const anchor = useRef<number | undefined>(undefined);
  const scroll = useTimelineScroll();
  const parts = messages.flatMap((message) => message.parts);
  useLayoutEffect(() => {
    const before = anchor.current;
    anchor.current = undefined;
    const viewport = scroll?.viewport();
    if (before === undefined || !header.current || !viewport) return;
    // Opening or closing never moves the header under the pointer, and stops following new output.
    scroll!.revealOffset(viewport.scrollTop + header.current.getBoundingClientRect().top - before, "instant");
  }, [open]);
  useLayoutEffect(() => {
    // Stick to the very top of the conversation, above its padding, so nothing shows above the header.
    const viewport = scroll?.viewport();
    if (open && header.current && viewport) header.current.style.top = `-${parseFloat(getComputedStyle(viewport).paddingTop) || 0}px`;
  });
  const toggle = () => {
    anchor.current = header.current?.getBoundingClientRect().top;
    setToggled(!open);
  };
  const label = live ? workLiveLine(parts, { waiting, answering }) : workDoneLabel(parts, duration);
  const alerts = open ? [] : workAlerts(parts, live, { taskFailed, codeModeChildren });
  return <div className={`work-log${open ? " is-open" : ""}${live ? " is-live" : ""}`} data-message-ids={messages.map((message) => message.id).join(" ")}>
    <button ref={header} type="button" className="work-log-header" aria-expanded={open} onClick={toggle} title={label}>
      {live ? <span className={`work-log-spinner${waiting ? " is-paused" : ""}`} aria-hidden="true" /> : null}
      <span className="work-log-label">{label}</span>
      {live ? <WorkElapsed since={startedAt} /> : null}
      <span className="work-log-chevron" aria-hidden="true">{open ? "⌄" : "›"}</span>
    </button>
    {alerts.map((alert) => <WorkAlertRow key={alert.callId} alert={alert} correction={props.liveTool?.(alert.callId)?.correction} />)}
    {open ? <div className="work-log-body">
      {agentStrip}
      {workItems(messages).map((item) => {
        if (item.kind === "note") return <div key={item.key} className="work-log-note">{item.parts.map((part) => <HistoryPartView key={part.id} part={part} {...props} />)}</div>;
        if (item.kind === "thinking") return <ThinkingRow key={item.key} parts={item.parts} quotable={!live || settledText(item.parts)} {...props} />;
        if (item.kind === "tools") return <ToolRun key={item.key} category={item.category} parts={item.parts} {...props} />;
        if (item.kind === "tool") return <ToolHistory key={item.key} tool={partTool(item.part)} failure={failureAssessments.get(item.part.callId!)}
          codeModeChildren={codeModeChildren.get(item.part.callId!)} deferCodeModeFetch {...props} />;
        if (item.kind === "message") return <HistoryMessageView key={item.key} message={item.message} {...props} />;
        return <HistoryPartView key={item.key} part={item.part} {...props} />;
      })}
    </div> : null}
  </div>;
}

function WorkElapsed({ since }: { since: number | undefined }) {
  const elapsed = useElapsed(since);
  return elapsed === undefined ? null : <span className="work-log-elapsed">· {formatElapsed(elapsed)}</span>;
}

function WorkAlertRow({ alert, correction }: { alert: WorkAlert; correction: LiveToolState["correction"] }) {
  return <div className={`work-log-alert work-log-alert-${alert.kind}`} role="note">
    <p><span className="work-log-alert-title">{alert.title}</span>{alert.text ? <span className="work-log-alert-text">{alert.text}</span> : null}</p>
    {alert.kind === "blocked" && correction ? <ToolCorrection {...correction} /> : null}
  </div>;
}

function useElapsed(since: number | undefined): number | undefined {
  const now = useVisibleClock(since !== undefined);
  return since === undefined ? undefined : Math.max(0, now - since);
}

function PendingMessage({ input, onChange, ...props }: HistoryProps & { input: RuntimeSessionInput; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [withdrawn, setWithdrawn] = useState(false);
  async function withdraw() {
    if (busy || !props.transport.cancelInput) return;
    setBusy(true); setError(undefined);
    try { await props.transport.cancelInput(props.sessionId, input.inputId, input.revision); setWithdrawn(true); onChange(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "撤回未成功"); }
    finally { setBusy(false); }
  }
  if (withdrawn) return null;
  if (input.notice) return <NoticeMessageView notice={input.notice} text={input.text} pending inputId={input.inputId} />;
  if (input.senderAgentPath) return <AgentMessageView sender={input.senderAgentPath} text={input.text} pending inputId={input.inputId} />;
  return <article className="timeline-item message message-user pending-message" data-input-id={input.inputId}>
    <div className="message-content"><div className="message-body"><MarkdownText text={input.text} /></div>
      <div className="message-receipt"><span>已保存 · {props.inputQueue?.paused ? "继续后读取" : "下一步读取"}</span>
        {input.state === "pending" && props.transport.cancelInput ? <details className="message-menu"><summary aria-label="消息操作">···</summary><button disabled={busy} onClick={() => void withdraw()}>撤回</button></details> : null}
      </div>{error ? <p role="alert">{error}</p> : null}
    </div>
  </article>;
}

/** Every text part has been committed, so selecting it never chases a stream. */
function settledText(parts: readonly HistoryPart[]): boolean {
  return parts.every((part) => part.type !== "text" && part.type !== "reasoning" || part.completion === "completed");
}

function HistoryMessageView({ message, entries, actions, quotable, ...props }: HistoryProps & { message: HistoryMessage; entries?: ProcessEntry[]; actions?: boolean; quotable?: boolean }) {
  if (message.role === "user" && message.notice) {
    const text = message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    return <NoticeMessageView notice={message.notice} text={text} messageId={message.id} />;
  }
  if (message.role === "user" && message.senderAgentPath) {
    const text = message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    return <AgentMessageView sender={message.senderAgentPath} text={text} messageId={message.id} />;
  }
  return <article className={`timeline-item message message-${message.role}${actions ? " has-actions" : ""}`} data-message-id={message.id}>
    <div className="message-content">
      <div className="message-body" data-quote-source={quotable && props.onQuote ? "reply" : undefined}>{(entries ?? processEntries([message])[0]!.entries).map((entry) => entry.kind === "reasoning"
        ? <ReasoningDisclosure key={entry.id} parts={entry.parts.map((part) => ({ ...part, more: part.hasMore ? <FullPartText {...props} part={part} /> : undefined }))} />
        : <HistoryPartView key={entry.part.id} part={entry.part} {...props} />)}</div>
      {message.role === "user" && message.inputId && !message.readAt ? <p className="message-receipt">已保存 · 下一步读取</p> : null}
    </div>
    {actions ? <MessageActions message={message} /> : null}
  </article>;
}

/** Time and copy under a request or a final answer; the latest task keeps them visible. */
function MessageActions({ message }: { message: HistoryMessage }) {
  const [copied, setCopied] = useState(false);
  const text = message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n\n").trim();
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return <div className="message-actions">
    <time dateTime={new Date(message.createdAt).toISOString()}>{messageTime(message.createdAt)}</time>
    {text ? <button type="button" className="message-copy" aria-label={copied ? "已复制" : "复制"} title={copied ? "已复制" : "复制"}
      onClick={() => { void writeClipboard(text).then(setCopied); }}>
      <svg viewBox="0 0 24 24" aria-hidden="true">{copied ? <path d="m5 12.5 4.5 4.5L19 7.5" />
        : <path d="M9 9h10v11H9zM5 15V4h10" />}</svg>
    </button> : null}
  </div>;
}

/** Messages between agents are collaboration context, not something the person typed or can withdraw. */
export function AgentMessageView({ sender, text, pending = false, inputId, messageId }: { sender: AgentPath; text: string; pending?: boolean; inputId?: string; messageId?: string }) {
  return <article className="timeline-item agent-message" data-input-id={inputId} data-message-id={messageId}>
    <p className="agent-message-from">
      <span className="agent-message-icon" aria-hidden="true" />
      <strong>{agentSenderName(sender)}</strong><span>发来消息</span>{pending ? <small>等待读取</small> : null}
    </p>
    <div className="agent-message-body"><MarkdownText text={agentInputBody(text, sender)} compact /></div>
  </article>;
}

/** Background work reporting back: one compact row, its output on request. Nobody typed it, so it has no actions. */
export function NoticeMessageView({ notice, text, pending = false, inputId, messageId }: { notice: RuntimeInputNotice; text: string; pending?: boolean; inputId?: string; messageId?: string }) {
  const display = noticeDisplay(notice, text);
  return <article className={`timeline-item runtime-notice${display.failed ? " is-failed" : ""}`} data-input-id={inputId} data-message-id={messageId}>
    <p className="runtime-notice-row">
      <StepIcon category={notice.kind === "process" ? "command" : "agent"} />
      <span className="runtime-notice-title">{display.title}</span>
      {display.subject ? <code className="history-tool-subject">{display.subject}</code> : null}
      {display.status ? <span className="step-status">{display.status}</span> : null}
      {pending ? <small>等待读取</small> : null}
    </p>
    {display.detail ? <details className="runtime-notice-detail"><summary>{display.detail.label}</summary>
      {display.detail.kind === "output" ? <pre>{display.detail.text}</pre> : <MarkdownText text={display.detail.text} compact />}
    </details> : null}
  </article>;
}

function HistoryPartView({ part, ...props }: HistoryProps & { part: HistoryPart }) {
  if (part.callId) {
    return <ToolHistory {...props} tool={partTool(part)} />;
  }
  const streaming = !part.completion && (props.status === "running" || props.status === "cancelling");
  return <>{part.text ? <MarkdownText text={part.text} streaming={streaming} /> : part.type === "image" ? <p className="attachment">图片附件 · {part.filename ?? part.mimeType}</p> : null}
    {part.completion === "cancelled" || part.completion === "failed" ? <p className="work-history-note">{incompleteNote(part.completion)}</p> : null}
    {part.hasMore ? <FullPartText {...props} part={part} /> : null}</>;
}

function FullPartText({ part, ...props }: HistoryProps & { part: HistoryPart }) {
  return <details className="tool-details"><summary>查看完整内容</summary><ContentOnOpen {...props} revision={part.completion} kind="part" id={part.id} field="text" /></details>;
}

function incompleteNote(completion: string | undefined): string | undefined {
  return completion === "cancelled" ? "已停止，内容未完成" : completion === "failed" ? "生成失败，内容未完成" : undefined;
}

/** One disclosure for a run of thinking, shared by the history timeline and live transcripts. */
export function ReasoningDisclosure({ parts }: { parts: ReadonlyArray<{ id: string; text: string; completion?: string | undefined; more?: ReactNode }> }) {
  const visible = parts.filter((part) => part.text.trim() || part.more);
  if (!visible.length) return null;
  const incomplete = incompleteNote(visible.at(-1)!.completion);
  return <details className="work-reasoning"><summary>思考过程{incomplete ? ` · ${incomplete}` : ""}</summary>
    {visible.map((part) => <Fragment key={part.id}>{part.text.trim() ? <MarkdownText text={part.text} compact /> : null}{part.more}</Fragment>)}
  </details>;
}

function partDelivery(part: HistoryPart, workspace?: string): { path: string; title?: string; description?: string } | undefined {
  if (part.toolName !== "present_file" || part.status !== "completed" || !workspace) return undefined;
  try {
    const value = JSON.parse(part.text) as Record<string, unknown>;
    const path = typeof value.path === "string" && value.type === "presented_file" ? localResultPath(value.path, workspace) : undefined;
    if (path) return { path, ...(typeof value.title === "string" ? { title: value.title } : {}), ...(typeof value.description === "string" ? { description: value.description } : {}) };
  } catch { /* A delivery requires a complete explicit result. */ }
  return undefined;
}

const STEP_ICON_PATHS: Record<StepCategory, string> = {
  think: "M12 3v3m0 12v3M3 12h3m12 0h3M6.3 6.3l2.1 2.1m7.2 7.2 2.1 2.1M6.3 17.7l2.1-2.1m7.2-7.2 2.1-2.1",
  read: "M7 3h7l5 5v13H7zM14 3v5h5",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM20 20l-4.2-4.2",
  edit: "M4 20h4L19 9l-4-4L4 16v4ZM14 6l4 4",
  command: "M4 5h16v14H4zM8 10l3 2-3 2m5 1h3",
  web: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18",
  agent: "M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3 20c0-3.3 2.7-6 6-6s6 2.7 6 6m1-9a3 3 0 1 0 0-6m5 15c0-3-2-5.4-4.5-5.9",
  other: "M6 6h12v12H6z",
};

function StepIcon({ category, running = false }: { category: StepCategory; running?: boolean }) {
  return running ? <span className="step-icon step-spinner" aria-hidden="true" />
    : <svg className="step-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d={STEP_ICON_PATHS[category]} /></svg>;
}

/** A run of thinking is one quiet row, "思考 · 6 秒 ›"; its text only on request. */
function ThinkingRow({ parts, quotable, ...props }: HistoryProps & { parts: readonly HistoryPart[]; quotable?: boolean }) {
  const [open, setOpen] = useState(false);
  const visible = parts.filter((part) => part.text.trim() || part.hasMore);
  if (!visible.length) return null;
  const incomplete = incompleteNote(visible.at(-1)!.completion);
  const label = visible.some((part) => !part.completion) && props.status === "running" ? "思考中…" : thinkingLabel(visible);
  return <div className="work-log-thinking">
    <button type="button" className="process-row work-log-row" aria-expanded={open} onClick={() => setOpen(!open)}>
      <StepIcon category="think" />
      <span className="step-title">{label}</span>
      {incomplete ? <small className="step-status">{incomplete}</small> : null}
      <span className="work-log-row-chevron" aria-hidden="true">{open ? "⌄" : "›"}</span>
    </button>
    {open ? <div className="process-row-body" data-quote-source={quotable && props.onQuote ? "reasoning" : undefined}>{visible.map((part) => <Fragment key={part.id}>
      {part.text.trim() ? <MarkdownText text={part.text} compact /> : null}{part.hasMore ? <FullPartText {...props} part={part} /> : null}</Fragment>)}</div> : null}
  </div>;
}

/** A finished run of reads (or searches) is one row; its individual steps on request. */
function ToolRun({ category, parts, ...props }: HistoryProps & { category: "read" | "search"; parts: readonly HistoryPart[] }) {
  const [open, setOpen] = useState(false);
  const { title, subjects } = toolRunLabel(category, parts);
  const shown = subjects.slice(0, 2).join("、") + (subjects.length > 2 ? `、+${subjects.length - 2}` : "");
  return <div className="work-log-run">
    <button type="button" className="process-row work-log-row" aria-expanded={open} onClick={() => setOpen(!open)}>
      <StepIcon category={category} />
      <span className="step-title">{title}</span>
      {shown ? <span className="step-preview" title={subjects.join("\n")}>{shown}</span> : null}
      <span className="work-log-row-chevron" aria-hidden="true">{open ? "⌄" : "›"}</span>
    </button>
    {open ? <div className="work-log-run-steps">{parts.map((part) => <ToolHistory key={part.id} tool={partTool(part)} {...props} />)}</div> : null}
  </div>;
}

export function ToolHistory({ tool, failure, codeModeChildren, deferCodeModeFetch = false, ...props }: HistoryProps & { tool: HistoryTool;
  failure?: FailureAssessment | undefined; codeModeChildren?: readonly HistoryTool[] | undefined; deferCodeModeFetch?: boolean | undefined }) {
  const [open, setOpen] = useState(false);
  const fetchedHeadline = useCodeModeHeadline(props, tool, deferCodeModeFetch || codeModeChildren !== undefined);
  const delegated = codeModeChildren !== undefined ? codeModeHeadline(codeModeChildren) : fetchedHeadline;
  const subject = tool.subject ?? delegated?.subject;
  const live = props.liveTool?.(tool.id);
  const tone = failure?.impact === "recovered" ? "recovered" : failure?.impact === "blocked" ? "blocked" : stepTone(tool.status);
  const tail = tone === "running" && live?.output ? outputTail(live.output) : undefined;
  const errorText = tone === "recovered" ? undefined
    : failure?.consequence ?? (tool.errorSummary ? (tool.status === "rejected" ? `拦截原因：${tool.errorSummary}` : tool.errorSummary) : undefined);
  return <div className={`process-step step-${tone}`}>
    <details className="process-row-details" data-status={tool.status} data-failure-impact={failure?.impact} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="process-row">
        <StepIcon category={delegated ? "agent" : stepCategory({ type: "tool_call", toolName: tool.name })} running={tone === "running"} />
        <span className="step-title">{delegated?.title ?? historyToolTitle(tool.name)}</span>
        {subject ? <code className="history-tool-subject" title={subject}>{subject}</code> : null}
        {tone === "done" ? null : tone === "recovered"
          ? <small className="step-status step-status-recovered">已重试</small>
          : <small className={`step-pill step-pill-${tone}`}>{tone === "blocked" ? historyToolStatus("rejected") : historyToolStatus(tool.status)}</small>}
      </summary>
      {open ? <div className="process-row-body">
        {(["input", "output", "error"] as const).map((field) => <details key={field}><summary>{{ input: "调用参数", output: "执行结果", error: "错误详情" }[field]}</summary><ContentOnOpen {...props} revision={tool.status} kind="tool" id={tool.id} field={field} /></details>)}
        <ToolChildren {...props} parentCallId={tool.id} />
      </div> : null}
    </details>
    {errorText ? <p className="history-tool-error">{errorText}</p> : null}
    {tool.status === "rejected" && live?.correction ? <ToolCorrection {...live.correction} /> : null}
    {tail ? <pre className="step-live-output" aria-label="实时输出">{tail}</pre> : null}
  </div>;
}

/** Approve one model-denied action; the click itself never runs the tool. */
export function ToolCorrection({ status, correct }: { status: ToolCorrectionStatus; correct(): void }) {
  const message = correctionMessage(status);
  return <div className="history-tool-correction">
    {status.kind === "recorded" ? null : <button type="button" className="secondary" disabled={status.kind === "submitting"} onClick={correct}>
      {status.kind === "submitting" ? "正在记录…" : CORRECTION_BUTTON_LABEL}</button>}
    {message ? <p role={status.kind === "failed" ? "alert" : "status"}>{message}</p> : null}
  </div>;
}

const MAX_CODE_MODE_CHILD_PAGES = 8;

/** Follow `nextAfterToolId` cursors so scripts with >50 child calls load completely. */
export async function loadAllCodeModeChildren(
  fetchPage: NonNullable<ControlTransport["historyTools"]>,
  query: { sessionId: string; targetSessionId?: string; parentCallId: string },
): Promise<HistoryTool[]> {
  const tools: HistoryTool[] = [];
  let afterToolId: string | undefined;
  for (let pageIndex = 0; pageIndex < MAX_CODE_MODE_CHILD_PAGES; pageIndex += 1) {
    const page = await fetchPage({ ...query, ...(afterToolId ? { afterToolId } : {}) });
    tools.push(...page.tools);
    if (!page.nextAfterToolId || page.nextAfterToolId === afterToolId) break;
    afterToolId = page.nextAfterToolId;
  }
  return tools;
}

/**
 * Load nested calls for each Code Mode step once per task so both summary impact and row headlines
 * stay accurate. Settled calls are cached by `(callId, status)` so live refreshes only re-fetch
 * currently running Code Mode steps.
 */
function useTaskCodeModeChildren({ transport, sessionId, targetSessionId, refreshed }: HistoryProps, parts: readonly HistoryPart[]): ReadonlyMap<string, readonly HistoryTool[]> {
  const [childrenByCall, setChildrenByCall] = useState<ReadonlyMap<string, readonly HistoryTool[]>>(() => new Map());
  const loadedStatusRef = useRef(new Map<string, string>());
  const scopeKey = `${sessionId}:${targetSessionId ?? ""}`;
  const prevScopeRef = useRef({ scopeKey, transport });
  const codeModeCalls = parts.filter((part) => part.callId && part.toolName === "code_mode");
  const signature = codeModeCalls.map((part) => `${part.callId}:${part.status ?? ""}`).join("|");
  const hasRunning = codeModeCalls.some((part) => part.status === "running");
  const live = hasRunning ? refreshed : undefined;
  useEffect(() => {
    if (prevScopeRef.current.scopeKey !== scopeKey || prevScopeRef.current.transport !== transport) {
      prevScopeRef.current = { scopeKey, transport };
      loadedStatusRef.current.clear();
      setChildrenByCall(new Map());
    }
    const fetchPage = transport.historyTools;
    if (!fetchPage || !signature) return;
    const entries = signature.split("|").map((entry) => {
      const sep = entry.lastIndexOf(":");
      return { id: entry.slice(0, sep), status: entry.slice(sep + 1) };
    });
    const toFetch = entries.filter(({ id, status }) => status === "running" || loadedStatusRef.current.get(id) !== status);
    if (!toFetch.length) return;
    let current = true;
    void Promise.all(toFetch.map(async ({ id, status }) => {
      try {
        const tools = await loadAllCodeModeChildren(fetchPage, {
          sessionId,
          ...(targetSessionId ? { targetSessionId } : {}),
          parentCallId: id,
        });
        return { id, status, tools };
      } catch {
        return undefined;
      }
    })).then((results) => {
      if (!current) return;
      const fetched = results.filter((item): item is { id: string; status: string; tools: HistoryTool[] } => item !== undefined);
      if (!fetched.length) return;
      for (const item of fetched) loadedStatusRef.current.set(item.id, item.status);
      setChildrenByCall((previous) => {
        const next = new Map(previous);
        for (const item of fetched) next.set(item.id, item.tools);
        return next;
      });
    });
    return () => { current = false; };
  }, [scopeKey, transport, sessionId, targetSessionId, signature, live]);
  return childrenByCall;
}

/** Code Mode children load with the row when rendered outside a task group. */
function useCodeModeHeadline({ transport, sessionId, targetSessionId, refreshed }: HistoryProps, tool: HistoryTool, skip = false) {
  const [headline, setHeadline] = useState<ReturnType<typeof codeModeHeadline>>();
  const codeMode = !skip && tool.name === "code_mode" && Boolean(transport.historyTools);
  // A running script can start agents at any moment; finished rows only reload when their status changes.
  const live = tool.status === "running" ? refreshed : undefined;
  useEffect(() => {
    if (!codeMode) return;
    let current = true;
    transport.historyTools!({ sessionId, ...(targetSessionId ? { targetSessionId } : {}), parentCallId: tool.id })
      .then((page) => { if (current) setHeadline(codeModeHeadline(page.tools)); }, () => undefined);
    return () => { current = false; };
  }, [codeMode, sessionId, targetSessionId, tool.id, tool.status, live]);
  return headline;
}

function stepTone(status: string): "done" | "running" | "review" | "failed" | "blocked" | "stopped" | "recovered" {
  if (status === "completed") return "done";
  if (status === "waiting_for_approval") return "review";
  if (status === "rejected") return "blocked";
  if (status === "failed") return "failed";
  if (status === "cancelled" || status === "interrupted") return "stopped";
  return "running";
}

/** Only the enclosing disclosure opening starts I/O; collapsed rows fetch nothing. */
function ContentOnOpen(props: HistoryProps & { kind: "part" | "tool"; id: string; field: HistoryContent["field"] }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const details = ref.current?.parentElement as HTMLDetailsElement | null;
    if (!details) return;
    const update = () => setOpen(details.open);
    details.addEventListener("toggle", update); update();
    return () => details.removeEventListener("toggle", update);
  }, []);
  return <div ref={ref}>{open ? <ContentChunks {...props} /> : null}</div>;
}

function ContentChunks({ transport, sessionId, targetSessionId, kind, id, field, revision }: HistoryProps & { kind: "part" | "tool"; id: string; field: HistoryContent["field"] }) {
  const [page, setPage] = useState<HistoryContent>();
  const [cursors, setCursors] = useState([0]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const offset = cursors.at(-1)!;
  useEffect(() => {
    let current = true;
    setLoading(true); setError(undefined);
    transport.historyContent!({ sessionId, ...(targetSessionId ? { targetSessionId } : {}), kind, id, field, offset }).then((result) => {
      if (current) setPage(result);
    }, (cause) => { if (current) setError(cause instanceof Error ? cause.message : "读取失败"); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [sessionId, targetSessionId, kind, id, field, offset, retry, revision]);
  return <div className="history-content">
    {loading ? <p role="status">正在读取详情…</p> : null}
    {error ? <p role="alert">{error} <button onClick={() => setRetry((value) => value + 1)}>重试</button></p> : null}
    {page ? <pre>{page.text || "（无内容）"}</pre> : null}
    <nav aria-label="详情分页">
      {cursors.length > 1 ? <button disabled={loading} onClick={() => setCursors((values) => values.slice(0, -1))}>上一段</button> : null}
      {page?.nextOffset !== undefined ? <button disabled={loading || Boolean(error)} onClick={() => setCursors((values) => [...values, page.nextOffset!])}>下一段</button> : null}
    </nav>
  </div>;
}

function ToolChildren({ transport, sessionId, targetSessionId, parentCallId, ...props }: HistoryProps & { parentCallId: string }) {
  const [tools, setTools] = useState<HistoryTool[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const alive = useRef(true);
  async function load(afterToolId?: string) {
    if (loading) return;
    setLoading(true); setError(undefined);
    try {
      const page = await transport.historyTools!({ sessionId, ...(targetSessionId ? { targetSessionId } : {}), parentCallId, ...(afterToolId ? { afterToolId } : {}) });
      if (alive.current) { setTools((previous) => afterToolId ? [...previous, ...page.tools] : page.tools); setCursor(page.nextAfterToolId); }
    } catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : "读取失败"); }
    finally { if (alive.current) setLoading(false); }
  }
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, [parentCallId]);
  return <div>{tools.map((tool) => <ToolHistory key={tool.id} tool={tool} transport={transport} sessionId={sessionId} {...(targetSessionId ? { targetSessionId } : {})} {...props} />)}
    {error ? <p role="alert">{error} <button onClick={() => void load(cursor)}>重试</button></p> : null}
    {cursor ? <button disabled={loading} onClick={() => void load(cursor)}>更多子调用</button> : null}</div>;
}
