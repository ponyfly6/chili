import type { ChiliEvent } from "@chili/protocol";
import {
  applyRuntimeEvent,
  chatSessionView,
  jsonEventArrayUtf8Bytes,
  reduceRuntimeEvents,
  retainReplayableRuntimeEvents,
  runtimeEventDependencyKey,
  runtimeEventJsonUtf8Bytes,
  runtimeEventProvides,
  runtimeEventRequires,
  type ChatSessionView,
  type ChatTranscriptItem,
  type ChiliRuntimeView,
  type RuntimeApprovalView,
  type RuntimePendingApprovalRequest,
} from "@chili/sdk";
import type {
  RuntimeMessagePartOmission,
  RuntimeSnapshot,
  UserInputRequest,
} from "../shared/contracts.js";
import { serializedJsonUtf8Bytes } from "./json-bytes.js";

export interface RuntimeEventLimits {
  maxEvents: number;
  maxBytes: number;
}

const DEFAULT_RUNTIME_EVENT_LIMITS: RuntimeEventLimits = {
  // Renderer snapshots may arrive with up to 20k events, but retaining that
  // many during a high-frequency live stream would copy/sort a 20k array for
  // every delta. Compact once, then keep the interactive window much smaller.
  maxEvents: 2_000,
  maxBytes: 4_000_000,
};
const LIVE_WINDOW_LOW_WATER_RATIO = 0.75;
const MAX_PENDING_APPROVALS = 2_000;
const MAX_PENDING_APPROVAL_BYTES = 1_000_000;

interface LiveEventWindowState {
  events: ChiliEvent[];
  bytes: number;
  limitsKey: string;
  providers: ReadonlySet<string>;
  runtime: ChiliRuntimeView;
  omittedMessageParts: RuntimeMessagePartOmission[];
  fullRetentionPasses: number;
  fullProjectionReplays: number;
  incrementalProjectionUpdates: number;
  initializationTruncated: boolean;
  initializationBudgetTruncated: boolean;
  initializationDependencyTruncated: boolean;
}

const liveEventWindowCache = new WeakMap<RuntimeSnapshot, LiveEventWindowState>();
const directRuntimeCache = new WeakMap<RuntimeSnapshot, ChiliRuntimeView>();
const MESSAGE_OMISSION_MARKER = "[Earlier message content omitted]\n";
const TOOL_RESULT_OMISSION_MARKER = "[Earlier tool result content omitted]\n";

export interface SessionPresentation {
  runtime: ChiliRuntimeView;
  chat: ChatSessionView;
  pendingApprovals: RuntimeApprovalView[];
  pendingInputs: UserInputRequest[];
  latestTurnId?: string;
}

export interface DesktopWorkItem {
  id: string;
  kind: "work";
  items: ChatTranscriptItem[];
  active: boolean;
  toolCount: number;
  failureCount: number;
  status: "running" | "waiting" | "completed" | "failed" | "cancelled";
  statusReason?: string;
  startedAt: number;
  updatedAt: number;
  turnId?: string;
}

type DesktopMessageItem = Extract<ChatTranscriptItem, { kind: "message" }>;

export type DesktopTimelineItem = DesktopMessageItem | DesktopWorkItem;

type DesktopTimelineRuntime = Pick<
  ChiliRuntimeView,
  "messages" | "toolCalls" | "turnStatuses" | "turnStartedAt"
>;

export function presentSession(snapshot: RuntimeSnapshot): SessionPresentation {
  const runtime = runtimeProjection(snapshot);
  const chat = compactDesktopTranscript(chatSessionView(runtime, {
    sessionId: snapshot.sessionId as never,
    limit: 5_000,
    requireSession: true,
  }));
  const pendingApprovals = snapshot.pendingApprovals
    .map(authoritativeApprovalView)
    .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  const terminalInputIds = new Set(snapshot.events.flatMap((event) => {
    if (event.type === "user_input.resolved" || event.type === "user_input.cancelled") {
      return [String(event.payload.inputId)];
    }
    return [];
  }));
  const pendingInputs = snapshot.pendingInputs
    .filter((input) => !terminalInputIds.has(input.id))
    .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  const latestTurnId = latestTurn(snapshot.events, snapshot.sessionId);
  return {
    runtime,
    chat,
    pendingApprovals,
    pendingInputs,
    ...(latestTurnId ? { latestTurnId } : {}),
  };
}

/**
 * Tool calls already have dedicated compact rows in the desktop timeline.
 * Remove their duplicate message parts so raw tool output cannot take over the
 * conversation; orphaned parts remain available as a collapsed fallback.
 */
export function compactDesktopTranscript(chat: ChatSessionView): ChatSessionView {
  const representedCallIds = new Set(chat.items.flatMap((item) => (
    item.kind === "tool" ? [String(item.id)] : []
  )));
  let changed = false;
  const items = chat.items.flatMap((item): ChatTranscriptItem[] => {
    if (item.kind !== "message") return [item];
    const parts = item.parts.filter((part) => {
      if ((part.type === "tool_call" || part.type === "tool_result")
        && representedCallIds.has(String(part.callId))) {
        changed = true;
        return false;
      }
      return true;
    });
    if (parts.length === 0) {
      changed = true;
      return [];
    }
    return parts.length === item.parts.length ? [item] : [{ ...item, parts }];
  });
  return changed ? { ...chat, items } : chat;
}

/**
 * A submitted user request can span many runtime turns (one per model/tool
 * exchange). Keep all of those turns in one stable disclosure. Resolve turn
 * ownership from messages first so late tool results stay with their request.
 *
 * Assistant messages are created before their later tool calls and may receive
 * both commentary and final-answer parts over time. Group by request first, then
 * place the work disclosure immediately before the answer so projection order
 * can never put a tool row below its final response.
 */
export function desktopTimelineItems(
  chat: ChatSessionView,
  runtime?: DesktopTimelineRuntime,
): DesktopTimelineItem[] {
  const compact = compactDesktopTranscript(chat);
  const requestByTurn = new Map<string, string>();
  const requestByIndex: string[] = [];
  const toolTurns = new Set<string>();
  const toolMessageIds = new Set<string>();
  let requestKey = "legacy:head";
  let latestRequestKey = requestKey;
  let precedingAssistant: string | undefined;
  // Use the original transcript: compacting removes duplicate tool-call parts.
  for (const item of chat.items) {
    const turnId = desktopTranscriptItemTurnId(item, runtime);
    if (item.kind === "message") {
      if (item.role === "user") {
        precedingAssistant = undefined;
        requestKey = turnId ? `turn:${turnId}` : `legacy:${String(item.id)}`;
      } else if (requestKey === "legacy:head" && turnId) {
        requestKey = `turn:${turnId}`;
      }
      if (turnId && !requestByTurn.has(turnId)) requestByTurn.set(turnId, requestKey);
      if (item.role === "assistant") precedingAssistant = String(item.id);
      if (item.parts.some((part) => part.type === "tool_call")) toolMessageIds.add(String(item.id));
    } else if (item.kind === "tool") {
      if (turnId) toolTurns.add(turnId);
      else if (precedingAssistant) toolMessageIds.add(precedingAssistant);
    }
  }
  requestKey = "legacy:head";
  compact.items.forEach((item, index) => {
    const turnId = desktopTranscriptItemTurnId(item, runtime);
    if (item.kind === "message" && item.role === "user") {
      requestKey = turnId ? `turn:${turnId}` : `legacy:${String(item.id)}`;
    } else if (requestKey === "legacy:head" && turnId) {
      requestKey = `turn:${turnId}`;
    }
    latestRequestKey = requestKey;
    requestByIndex[index] = requestKey;
    if (item.kind === "message" && turnId && !requestByTurn.has(turnId)) {
      requestByTurn.set(turnId, requestKey);
    }
  });
  const visible: Array<{
    item: DesktopMessageItem;
    key: string;
    position: number;
    sequence: number;
  }> = [];
  const workByKey = new Map<string, {
    items: Array<{ item: ChatTranscriptItem; sourceIndex: number; sequence: number }>;
    firstSourceIndex: number;
    firstSequence: number;
    turnId?: string;
    turnIds: Set<string>;
  }>();
  const timingByKey = new Map<string, { startedAt: number; updatedAt: number }>();
  const turnsByKey = new Map<string, Set<string>>();
  let sequence = 0;
  const sessionActive = chat.status === "running"
    || chat.status === "waiting_for_approval"
    || chat.status === "cancelling";

  const addVisible = (item: DesktopMessageItem, key: string, sourceIndex: number): void => {
    visible.push({ item, key, position: sourceIndex * 4 + 2, sequence });
    sequence += 1;
  };
  const addWork = (item: ChatTranscriptItem, key: string, turnId: string | undefined, sourceIndex: number): void => {
    const existing = workByKey.get(key);
    if (existing) {
      existing.items.push({ item, sourceIndex, sequence });
      if (turnId) existing.turnIds.add(turnId);
    } else {
      workByKey.set(key, {
        items: [{ item, sourceIndex, sequence }],
        firstSourceIndex: sourceIndex,
        firstSequence: sequence,
        turnIds: new Set(turnId ? [turnId] : []),
        ...(key.startsWith("turn:") ? { turnId: key.slice(5) } : {}),
      });
    }
    sequence += 1;
  };
  const updateTiming = (key: string, item: ChatTranscriptItem): void => {
    const startedAt = desktopTranscriptItemTime(item);
    const updatedAt = desktopTranscriptItemUpdatedTime(item, runtime);
    const existing = timingByKey.get(key);
    if (!existing) {
      timingByKey.set(key, { startedAt, updatedAt });
      return;
    }
    existing.startedAt = Math.min(existing.startedAt, startedAt);
    existing.updatedAt = Math.max(existing.updatedAt, updatedAt);
  };

  compact.items.forEach((item, sourceIndex) => {
    const turnId = desktopTranscriptItemTurnId(item, runtime);
    const key = (turnId ? requestByTurn.get(turnId) : undefined) ?? requestByIndex[sourceIndex] ?? "legacy:head";
    if (turnId) {
      const turns = turnsByKey.get(key) ?? new Set<string>();
      turns.add(turnId);
      turnsByKey.set(key, turns);
    }
    updateTiming(key, item);

    if (item.kind === "tool" || item.kind === "approval") {
      addWork(item, key, turnId, sourceIndex);
      return;
    }
    if (item.role === "tool") {
      addWork(item, key, turnId, sourceIndex);
      return;
    }
    if (item.role !== "assistant") {
      addVisible(item, key, sourceIndex);
      return;
    }
    const hasTools = toolMessageIds.has(String(item.id)) || Boolean(turnId && toolTurns.has(turnId));
    const isWork = (part: DesktopMessageItem["parts"][number]): boolean => isDesktopWorkPart(part)
      || (hasTools && part.type === "text" && part.phase === undefined && !part.synthetic);
    const workParts = item.parts.filter(isWork);
    const answerParts = item.parts.filter((part) => !isWork(part));
    if (workParts.length > 0) addWork({ ...item, parts: workParts }, key, turnId, sourceIndex);
    if (answerParts.length > 0) addVisible({ ...item, parts: answerParts }, key, sourceIndex);
  });

  const firstAnswerPosition = new Map<string, number>();
  for (const atom of visible) {
    if (atom.item.kind !== "message" || atom.item.role !== "assistant") continue;
    const current = firstAnswerPosition.get(atom.key);
    if (current === undefined || atom.position < current) firstAnswerPosition.set(atom.key, atom.position);
  }
  const work = [...workByKey.entries()].map(([key, bucket]) => {
    const ordered = bucket.items
      .sort((left, right) => left.sourceIndex - right.sourceIndex || left.sequence - right.sequence)
      .map(({ item }) => item);
    const tools = ordered.filter((item): item is Extract<ChatTranscriptItem, { kind: "tool" }> => item.kind === "tool");
    const timing = timingByKey.get(key);
    const turnStartedAt = bucket.turnId ? runtime?.turnStartedAt[String(bucket.turnId)] : undefined;
    const lastTurn = [...(turnsByKey.get(key) ?? bucket.turnIds)].sort((left, right) =>
      (runtime?.turnStartedAt[left] ?? 0) - (runtime?.turnStartedAt[right] ?? 0)).at(-1);
    const turnStatus = lastTurn ? runtime?.turnStatuses[lastTurn] : undefined;
    const latest = key === latestRequestKey;
    const active = latest && (sessionActive || (chat.status === "unknown" && (
      turnStatus === "running" || tools.some((tool) => ACTIVE_TOOL_STATUSES.has(tool.displayStatus))
    )));
    const status: DesktopWorkItem["status"] = active
      ? chat.status === "waiting_for_approval" || tools.some((tool) => tool.waitingForApproval) ? "waiting" : "running"
      : (latest && chat.status === "failed") || turnStatus === "failed" ? "failed"
      : (latest && chat.status === "cancelled") || turnStatus === "cancelled" ? "cancelled"
      : "completed";
    const item: DesktopWorkItem = {
      id: bucket.turnId ? `work:${bucket.turnId}` : `work:${key}`,
      kind: "work",
      items: ordered,
      active,
      status,
      ...(latest && chat.statusReason && (status === "failed" || status === "cancelled") ? { statusReason: chat.statusReason } : {}),
      toolCount: tools.length,
      failureCount: tools.filter((tool) => FAILED_TOOL_STATUSES.has(tool.displayStatus)).length,
      startedAt: turnStartedAt ?? timing?.startedAt ?? 0,
      updatedAt: timing?.updatedAt ?? turnStartedAt ?? 0,
      ...(bucket.turnId ? { turnId: bucket.turnId } : {}),
    };
    return {
      item,
      key,
      position: (firstAnswerPosition.get(key) ?? (bucket.firstSourceIndex * 4 + 3)) - 1,
      sequence: bucket.firstSequence,
    };
  });

  return [...visible, ...work]
    .sort((left, right) => left.position - right.position || left.sequence - right.sequence)
    .map(({ item }) => item);
}

const ACTIVE_TOOL_STATUSES = new Set(["queued", "checking", "waiting_permission", "running"]);
const FAILED_TOOL_STATUSES = new Set(["failed", "rejected"]);

function isDesktopWorkPart(
  part: Extract<ChatTranscriptItem, { kind: "message" }>["parts"][number],
): boolean {
  return part.type === "reasoning"
    || part.type === "summary"
    || part.type === "tool_call"
    || part.type === "tool_result"
    || (part.type === "text" && part.phase === "commentary");
}

function desktopTranscriptItemTime(item: ChatTranscriptItem): number {
  if (item.kind === "message") return item.createdAt;
  if (item.kind === "tool") return item.updatedAt;
  return item.resolvedAt ?? item.createdAt;
}

function desktopTranscriptItemUpdatedTime(
  item: ChatTranscriptItem,
  runtime?: DesktopTimelineRuntime,
): number {
  if (item.kind === "message") {
    const message = runtime?.messages[String(item.id)];
    return message?.completedAt ?? message?.updatedAt ?? item.completedAt ?? item.createdAt;
  }
  return desktopTranscriptItemTime(item);
}

function desktopTranscriptItemTurnId(
  item: ChatTranscriptItem,
  runtime?: DesktopTimelineRuntime,
): string | undefined {
  if (!runtime) return undefined;
  if (item.kind === "message") return runtime.messages[String(item.id)]?.turnId;
  if (item.kind === "tool") return runtime.toolCalls[String(item.id)]?.turnId;
  return item.callId ? runtime.toolCalls[String(item.callId)]?.turnId : undefined;
}

export function appendRuntimeEvent(
  snapshot: RuntimeSnapshot,
  event: ChiliEvent,
  limits: RuntimeEventLimits = DEFAULT_RUNTIME_EVENT_LIMITS,
): RuntimeSnapshot {
  if (event.type === "session.input_queue_changed" && event.sessionId === snapshot.sessionId
      && event.payload.revision >= (snapshot.inputQueue?.revision ?? 0)) {
    snapshot = { ...snapshot, inputQueue: event.payload };
  }
  requireRuntimeEventLimits(limits);
  const state = liveWindowState(snapshot, limits);
  const existing = state.events.findIndex((candidate) => candidate.id === event.id);
  let events: ChiliEvent[];
  let bytes: number;
  let providers = state.providers;
  let fullRetentionPasses = state.fullRetentionPasses;
  let fullProjectionReplays = state.fullProjectionReplays;
  let incrementalProjectionUpdates = state.incrementalProjectionUpdates;
  let truncated = state.initializationTruncated;
  let budgetTruncated = state.initializationBudgetTruncated;
  let dependencyTruncated = state.initializationDependencyTruncated;
  let compactedOrReplaced = false;

  const missing = runtimeEventRequires(event)
    .map(runtimeEventDependencyKey)
    .filter((key) => !state.providers.has(key));
  if (existing < 0 && missing.length > 0) {
    events = state.events;
    bytes = state.bytes;
    dependencyTruncated = true;
    truncated = true;
  } else if (existing >= 0) {
    const replaced = coalesceMessageStreams(state.events.map((candidate, index) => index === existing ? event : candidate));
    budgetTruncated ||= replaced.length > limits.maxEvents || jsonEventArrayUtf8Bytes(replaced) > limits.maxBytes;
    const retained = retainReplayableRuntimeEvents(replaced, { ...limits, preserveTransientEvents: true });
    events = retained.events;
    bytes = retained.bytes;
    providers = providedDependencyKeys(events);
    fullRetentionPasses += 1;
    compactedOrReplaced = true;
    truncated ||= retained.truncated;
    dependencyTruncated ||= retained.dependencyTruncated;
  } else {
    const appendedBytes = state.bytes + runtimeEventJsonUtf8Bytes(event) + (state.events.length > 0 ? 1 : 0);
    if (state.events.length + 1 <= limits.maxEvents && appendedBytes <= limits.maxBytes) {
      events = [...state.events, event];
      bytes = appendedBytes;
      const provided = runtimeEventProvides(event);
      if (provided.length > 0) {
        providers = new Set(state.providers);
        for (const reference of provided) (providers as Set<string>).add(runtimeEventDependencyKey(reference));
      }
    } else {
      const compacted = compactLiveEvents(state.events, event, limits);
      events = compacted.events;
      bytes = compacted.bytes;
      providers = providedDependencyKeys(events);
      fullRetentionPasses += compacted.passes;
      compactedOrReplaced = true;
      truncated ||= compacted.truncated;
      budgetTruncated ||= compacted.truncated;
      dependencyTruncated ||= compacted.dependencyTruncated;
    }
  }

  const omissionCandidates = existing >= 0
    ? state.events.map((candidate, index) => index === existing ? event : candidate)
    : existing < 0 && missing.length === 0
      ? [...state.events, event]
      : state.events;
  const omittedMessageParts = mergeMessagePartOmissions(
    state.omittedMessageParts,
    omissionCandidates,
    events,
  );

  const projectedApprovals = projectPendingApprovals(snapshot.pendingApprovals, event);
  const next: RuntimeSnapshot = {
    ...snapshot,
    events,
    pendingApprovals: projectedApprovals.approvals,
    pendingInputs: projectPendingInputs(snapshot.pendingInputs, event),
    ...(omittedMessageParts.length > 0 ? { omittedMessageParts } : {}),
  };
  if (omittedMessageParts.length === 0) delete next.omittedMessageParts;
  if (truncated) next.truncated = true;
  if (budgetTruncated || projectedApprovals.truncated) {
    next.truncated = true;
    next.warning = appendWarning(
      snapshot.warning,
      budgetTruncated
        ? `Live timeline events exceeded the ${limits.maxEvents}-event or ${limits.maxBytes}-byte renderer budget.`
        : "Live pending approvals exceeded the 2000-row or 1000000-byte renderer budget.",
    );
    if (projectedApprovals.truncated && budgetTruncated) {
      next.warning = appendWarning(
        next.warning,
        "Live pending approvals exceeded the 2000-row or 1000000-byte renderer budget.",
      );
    }
  }
  if (dependencyTruncated) {
    next.truncated = true;
    next.warning = appendWarning(
      next.warning,
      `A live event was omitted because its causal anchor was unavailable${missing.length > 0 ? ` (${missing.join(", ")})` : ""}.`,
    );
  }
  let runtime: ChiliRuntimeView;
  const incrementallyProjected = !compactedOrReplaced
    && existing < 0
    && missing.length === 0
    && events.at(-1)?.id === event.id
    ? applyIncrementalProjection(state.runtime, event)
    : undefined;
  if (incrementallyProjected) {
    runtime = incrementallyProjected;
    incrementalProjectionUpdates += 1;
  } else if (events === state.events && omittedMessagePartsEqual(state.omittedMessageParts, omittedMessageParts)) {
    runtime = state.runtime;
  } else {
    runtime = projectRuntimeEvents(events, omittedMessageParts);
    fullProjectionReplays += 1;
  }
  liveEventWindowCache.set(next, {
    events,
    bytes,
    limitsKey: runtimeEventLimitsKey(limits),
    providers,
    runtime,
    omittedMessageParts,
    fullRetentionPasses,
    fullProjectionReplays,
    incrementalProjectionUpdates,
    initializationTruncated: false,
    initializationBudgetTruncated: false,
    initializationDependencyTruncated: false,
  });
  return next;
}

export function runtimeEventSerializedBytes(event: ChiliEvent): number {
  return runtimeEventJsonUtf8Bytes(event);
}

export function runtimeEventRetentionDiagnostics(snapshot: RuntimeSnapshot): {
  retainedEvents: number;
  bytes: number;
  fullRetentionPasses: number;
  fullProjectionReplays: number;
  incrementalProjectionUpdates: number;
} {
  const state = liveEventWindowCache.get(snapshot);
  return {
    retainedEvents: snapshot.events.length,
    bytes: state?.bytes ?? jsonEventArrayUtf8Bytes(snapshot.events),
    fullRetentionPasses: state?.fullRetentionPasses ?? 0,
    fullProjectionReplays: state?.fullProjectionReplays ?? 0,
    incrementalProjectionUpdates: state?.incrementalProjectionUpdates ?? 0,
  };
}

export function boundedToolLiveOutput(
  deltas: readonly { delta: string; stream?: "stdout" | "stderr"; truncated?: boolean }[] | undefined,
  maxBytes = 16_384,
): string | undefined {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError("Tool output byte limit must be a positive safe integer");
  }
  if (!deltas || deltas.length === 0) return undefined;
  let previousStream: "stdout" | "stderr" | undefined;
  let text = "";
  for (const delta of deltas) {
    if (delta.stream && delta.stream !== previousStream) {
      if (text && !text.endsWith("\n")) text += "\n";
      text += `[${delta.stream}]\n`;
      previousStream = delta.stream;
    }
    text += delta.delta;
  }
  if (!text) return undefined;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const encoded = encoder.encode(text);
  const upstreamTruncated = deltas.some((delta) => delta.truncated === true);
  if (encoded.byteLength <= maxBytes && !upstreamTruncated) return text;
  const marker = "[Earlier tool output omitted]\n";
  const markerBytes = encoder.encode(marker);
  if (markerBytes.byteLength >= maxBytes) {
    return decoder.decode(markerBytes.slice(0, maxBytes));
  }
  const tailBytes = maxBytes - markerBytes.byteLength;
  let tailStart = Math.max(0, encoded.byteLength - tailBytes);
  while (tailStart < encoded.byteLength && (encoded[tailStart]! & 0xc0) === 0x80) tailStart += 1;
  return marker + decoder.decode(encoded.slice(tailStart));
}

export function visibleToolLiveOutput(
  finalOutput: string | undefined,
  deltas: readonly { delta: string; stream?: "stdout" | "stderr"; truncated?: boolean }[] | undefined,
  maxBytes = 16_384,
): string | undefined {
  return finalOutput === undefined ? boundedToolLiveOutput(deltas, maxBytes) : undefined;
}

export function runtimeEventRelated(snapshot: RuntimeSnapshot, event: ChiliEvent): boolean {
  if (!event.sessionId) return false;
  if (event.sessionId === snapshot.sessionId) return true;
  // Sub-agent cards are shown and decided by their root, even before the agent list catches up.
  if (event.type === "approval.requested" && event.payload.card?.rootSessionId === snapshot.sessionId) return true;
  if (event.type === "approval.resolved" && snapshot.pendingApprovals.some((approval) => approval.id === String(event.payload.approvalId))) return true;
  if (event.type === "session.created" && event.payload.agent) {
    const parentId = event.payload.agent.parentSessionId;
    if (parentId === snapshot.sessionId || snapshot.agents.some((agent) => agent.agentId === parentId)) return true;
  }
  for (const agent of snapshot.agents) {
    if (agent.agentId === event.sessionId) return true;
  }
  return false;
}

function projectPendingInputs(
  pendingInputs: readonly UserInputRequest[],
  event: ChiliEvent,
): UserInputRequest[] {
  if (event.type === "user_input.resolved" || event.type === "user_input.cancelled") {
    const inputId = String(event.payload.inputId);
    return pendingInputs.filter((input) => input.id !== inputId);
  }
  // DeferredUserInputQueue is the source of truth. A requested event can be
  // replayed after a hard crash even though its in-memory queue no longer
  // exists; App schedules a bounded listUserInputs refresh for live requests.
  return [...pendingInputs];
}

function projectPendingApprovals(
  pendingApprovals: readonly RuntimePendingApprovalRequest[],
  event: ChiliEvent,
): { approvals: RuntimePendingApprovalRequest[]; truncated: boolean } {
  if (event.type === "approval.resolved") {
    const approvalId = String(event.payload.approvalId);
    return {
      approvals: pendingApprovals.filter((approval) => approval.id !== approvalId),
      truncated: false,
    };
  }
  if (event.type !== "approval.requested") {
    return { approvals: [...pendingApprovals], truncated: false };
  }

  const row: RuntimePendingApprovalRequest = {
    id: String(event.payload.approvalId),
    permission: event.payload.permission,
    patterns: [...event.payload.patterns],
    createdAt: event.time,
  };
  if (event.sessionId) row.sessionId = event.sessionId;
  if (event.payload.callId) row.callId = event.payload.callId;
  if (event.payload.maxApprovalScope) row.maxApprovalScope = event.payload.maxApprovalScope;
  if (event.payload.metadata) row.metadata = event.payload.metadata;
  // Decidable human cards (design §6.1) keep their CAS revision and routing.
  if (event.payload.revision !== undefined) row.revision = event.payload.revision;
  if (event.payload.card) {
    row.card = event.payload.card;
    row.rootSessionId = event.payload.card.rootSessionId;
    row.actorSessionId = event.payload.card.actorSessionId;
  }
  const approvals = [
    ...pendingApprovals.filter((approval) => approval.id !== row.id),
    row,
  ];
  if (
    approvals.length <= MAX_PENDING_APPROVALS
    && serializedJsonUtf8Bytes(approvals) <= MAX_PENDING_APPROVAL_BYTES
  ) {
    return { approvals, truncated: false };
  }
  return { approvals: [...pendingApprovals], truncated: true };
}

function authoritativeApprovalView(approval: RuntimePendingApprovalRequest): RuntimeApprovalView {
  return {
    id: approval.id as never,
    permission: approval.permission,
    patterns: [...approval.patterns],
    status: "pending",
    createdAt: approval.createdAt,
    ...(approval.sessionId ? { sessionId: approval.sessionId } : {}),
    ...(approval.callId ? { callId: approval.callId as never } : {}),
    ...(approval.maxApprovalScope ? { maxApprovalScope: approval.maxApprovalScope } : {}),
    ...(approval.metadata ? { metadata: approval.metadata } : {}),
    ...(approval.revision !== undefined ? { revision: approval.revision } : {}),
    ...(approval.card ? { card: approval.card } : {}),
    ...(approval.rootSessionId ? { rootSessionId: approval.rootSessionId } : {}),
    ...(approval.actorSessionId ? { actorSessionId: approval.actorSessionId } : {}),
  };
}

function latestTurn(events: readonly ChiliEvent[], sessionId: string): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.sessionId !== sessionId
      || (event.type !== "turn.started" && event.type !== "turn.completed")) continue;
    return event.payload.turnId;
  }
  return undefined;
}

function runtimeProjection(snapshot: RuntimeSnapshot): ChiliRuntimeView {
  const live = liveEventWindowCache.get(snapshot);
  if (live) return live.runtime;
  const cached = directRuntimeCache.get(snapshot);
  if (cached) return cached;
  const runtime = projectRuntimeEvents(snapshot.events, snapshot.omittedMessageParts ?? []);
  directRuntimeCache.set(snapshot, runtime);
  return runtime;
}

function projectRuntimeEvents(
  events: readonly ChiliEvent[],
  omissions: readonly RuntimeMessagePartOmission[],
): ChiliRuntimeView {
  // The SDK projection intentionally mutates its view. Clone message parts at
  // this boundary so part deltas and tool status updates never mutate the
  // durable event payloads retained by the renderer.
  const runtime = reduceRuntimeEvents(events.map(projectionSafeEvent));
  if (omissions.length === 0) return runtime;
  const anchors = new Map<string, ChiliEvent>();
  for (const event of events) {
    if (event.type !== "message.part_added") continue;
    anchors.set(messagePartKey(String(event.payload.messageId), String(event.payload.part.id)), event);
  }
  for (const omission of omissions) {
    const message = runtime.messages[omission.messageId];
    const part = message?.parts.find((candidate) => String(candidate.id) === omission.partId);
    const anchor = anchors.get(messagePartKey(omission.messageId, omission.partId));
    if (!part || !anchor || anchor.type !== "message.part_added") continue;
    const anchorPart = anchor.payload.part;
    if (omission.field === "text" && (part.type === "text" || part.type === "reasoning")) {
      const seed = anchorPart.type === part.type ? anchorPart.text : "";
      part.text = insertOmissionMarker(part.text, seed, MESSAGE_OMISSION_MARKER);
    } else if (omission.field === "output" && part.type === "tool_result") {
      const seed = anchorPart.type === "tool_result" ? anchorPart.output : "";
      part.output = insertOmissionMarker(part.output, seed, TOOL_RESULT_OMISSION_MARKER);
    }
  }
  return runtime;
}

function projectionSafeEvent(event: ChiliEvent): ChiliEvent {
  if (event.type !== "message.part_added" && event.type !== "message.part_committed"
    && event.type !== "message.part_stream_snapshot") return event;
  return {
    ...event,
    payload: {
      ...event.payload,
      part: { ...event.payload.part },
    },
  } as ChiliEvent;
}

function insertOmissionMarker(value: string, seed: string, marker: string): string {
  if (value.includes(marker.trimEnd())) return value;
  const separator = seed.length > 0 && !seed.endsWith("\n") ? "\n" : "";
  if (value.startsWith(seed)) return `${seed}${separator}${marker}${value.slice(seed.length)}`;
  return `${marker}${value}`;
}

function applyIncrementalProjection(view: ChiliRuntimeView, event: ChiliEvent): ChiliRuntimeView | undefined {
  if (event.type === "message.part_stream_delta" || event.type === "message.part_stream_snapshot"
    || event.type === "message.part_committed") {
    const message = view.messages[String(event.payload.messageId)];
    const next: ChiliRuntimeView = {
      ...view,
      sessionIds: [...view.sessionIds],
      messages: cloneIndex(view.messages),
      sessions: cloneIndex(view.sessions),
      partIndex: cloneIndex(view.partIndex),
      committedPartIds: cloneIndex(view.committedPartIds),
      partStreamGaps: cloneIndex(view.partStreamGaps),
      transcriptOrder: cloneIndex(view.transcriptOrder),
    };
    if (message) {
      next.messages[message.id] = { ...message, parts: message.parts.map((part) => ({ ...part })) };
      cloneProjectionSession(next, view, String(message.sessionId));
    }
    if (event.sessionId) cloneProjectionSession(next, view, String(event.sessionId));
    return applyRuntimeEvent(next, projectionSafeEvent(event));
  }
  if (event.type === "message.part_delta") {
    const entry = view.partIndex[String(event.payload.partId)];
    const message = entry ? view.messages[entry.messageId] : undefined;
    const part = message?.parts[entry?.index ?? -1];
    if (!entry || !message || !part) return undefined;
    const next: ChiliRuntimeView = {
      ...view,
      messages: cloneIndex(view.messages),
      sessions: cloneIndex(view.sessions),
    };
    const parts = [...message.parts];
    parts[entry.index] = { ...part };
    next.messages[message.id] = { ...message, parts };
    cloneProjectionSession(next, view, String(message.sessionId));
    if (event.sessionId) cloneProjectionSession(next, view, String(event.sessionId));
    return applyRuntimeEvent(next, event);
  }
  if (event.type === "tool.output_delta") {
    const toolCall = view.toolCalls[String(event.payload.callId)];
    if (!toolCall) return undefined;
    const next: ChiliRuntimeView = {
      ...view,
      toolCalls: cloneIndex(view.toolCalls),
      sessions: cloneIndex(view.sessions),
    };
    next.toolCalls[toolCall.id] = {
      ...toolCall,
      ...(toolCall.liveOutput ? { liveOutput: [...toolCall.liveOutput] } : {}),
    };
    if (toolCall.sessionId) cloneProjectionSession(next, view, String(toolCall.sessionId));
    if (event.sessionId) cloneProjectionSession(next, view, String(event.sessionId));
    return applyRuntimeEvent(next, event);
  }
  return undefined;
}

function cloneProjectionSession(next: ChiliRuntimeView, source: ChiliRuntimeView, sessionId: string): void {
  const session = source.sessions[sessionId];
  if (!session || next.sessions[sessionId] !== session) return;
  next.sessions[sessionId] = {
    ...session,
    messageIds: [...session.messageIds],
    toolCallIds: [...session.toolCallIds],
    approvalIds: [...session.approvalIds],
  };
}

function cloneIndex<T>(value: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, value);
}

function mergeMessagePartOmissions(
  previous: readonly RuntimeMessagePartOmission[] | undefined,
  candidates: readonly ChiliEvent[],
  retained: readonly ChiliEvent[],
): RuntimeMessagePartOmission[] {
  const retainedIds = new Set(retained.map((event) => event.id));
  const anchoredParts = new Set(retained.flatMap((event) => event.type === "message.part_added"
    ? [messagePartKey(String(event.payload.messageId), String(event.payload.part.id))]
    : []));
  const completeParts = new Set(retained.flatMap((event) => event.type === "message.part_committed"
    || event.type === "message.part_stream_snapshot"
    ? [messagePartKey(String(event.payload.messageId), String(event.payload.part.id))]
    : []));
  const omissions = new Map<string, RuntimeMessagePartOmission>();
  for (const omission of previous ?? []) {
    const partKey = messagePartKey(omission.messageId, omission.partId);
    if (anchoredParts.has(partKey) && !completeParts.has(partKey)) omissions.set(messagePartOmissionKey(omission), omission);
  }
  for (const event of candidates) {
    if (event.type !== "message.part_delta" || retainedIds.has(event.id)) continue;
    if (event.payload.field !== "text" && event.payload.field !== "output") continue;
    const omission: RuntimeMessagePartOmission = {
      messageId: String(event.payload.messageId),
      partId: String(event.payload.partId),
      field: event.payload.field,
    };
    const partKey = messagePartKey(omission.messageId, omission.partId);
    if (anchoredParts.has(partKey) && !completeParts.has(partKey)) {
      omissions.set(messagePartOmissionKey(omission), omission);
    }
  }
  return [...omissions.values()].sort((left, right) => messagePartOmissionKey(left).localeCompare(messagePartOmissionKey(right)));
}

function omittedMessagePartsEqual(
  left: readonly RuntimeMessagePartOmission[] | undefined,
  right: readonly RuntimeMessagePartOmission[],
): boolean {
  const source = left ?? [];
  return source.length === right.length && source.every((omission, index) => {
    const candidate = right[index];
    return candidate?.messageId === omission.messageId
      && candidate.partId === omission.partId
      && candidate.field === omission.field;
  });
}

function messagePartKey(messageId: string, partId: string): string {
  return `${messageId}\u0000${partId}`;
}

function messagePartOmissionKey(omission: RuntimeMessagePartOmission): string {
  return `${messagePartKey(omission.messageId, omission.partId)}\u0000${omission.field}`;
}

function liveWindowState(snapshot: RuntimeSnapshot, limits: RuntimeEventLimits): LiveEventWindowState {
  const key = runtimeEventLimitsKey(limits);
  const cached = liveEventWindowCache.get(snapshot);
  if (cached?.limitsKey === key) return cached;
  const source = coalesceMessageStreams(snapshot.events);
  const sourceBytes = jsonEventArrayUtf8Bytes(source);
  const overBudget = source.length > limits.maxEvents || sourceBytes > limits.maxBytes;
  const retained = retainReplayableRuntimeEvents(
    source,
    { ...(overBudget ? lowWaterRuntimeEventLimits(limits) : limits), preserveTransientEvents: true },
  );
  const omittedMessageParts = mergeMessagePartOmissions(
    snapshot.omittedMessageParts,
    snapshot.events,
    retained.events,
  );
  const state: LiveEventWindowState = {
    events: retained.events,
    bytes: retained.bytes,
    limitsKey: key,
    providers: providedDependencyKeys(retained.events),
    runtime: projectRuntimeEvents(retained.events, omittedMessageParts),
    omittedMessageParts,
    fullRetentionPasses: 1,
    fullProjectionReplays: 1,
    incrementalProjectionUpdates: 0,
    initializationTruncated: retained.truncated,
    initializationBudgetTruncated: overBudget,
    initializationDependencyTruncated: retained.dependencyTruncated,
  };
  liveEventWindowCache.set(snapshot, state);
  return state;
}

function compactLiveEvents(
  events: readonly ChiliEvent[],
  appended: ChiliEvent,
  limits: RuntimeEventLimits,
): {
  events: ChiliEvent[];
  bytes: number;
  passes: number;
  dependencyTruncated: boolean;
  truncated: boolean;
} {
  const candidates = coalesceMessageStreams([...events, appended]);

  const lowWater = retainReplayableRuntimeEvents(candidates, { ...lowWaterRuntimeEventLimits(limits), preserveTransientEvents: true });
  if (lowWater.events.some((event) => event.id === appended.id)) {
    return {
      events: lowWater.events,
      bytes: lowWater.bytes,
      passes: 1,
      dependencyTruncated: lowWater.dependencyTruncated,
      truncated: lowWater.truncated,
    };
  }
  const fullBudget = retainReplayableRuntimeEvents(candidates, { ...limits, preserveTransientEvents: true });
  return {
    events: fullBudget.events,
    bytes: fullBudget.bytes,
    passes: 2,
    dependencyTruncated: fullBudget.dependencyTruncated,
    truncated: fullBudget.truncated,
  };
}

/** Keep a complete in-memory prefix when the bounded event window is compacted. */
function coalesceMessageStreams(events: readonly ChiliEvent[]): ChiliEvent[] {
  const latest = new Map<string, ChiliEvent>();
  for (const event of events) {
    if (event.type === "message.part_stream_delta") latest.set(event.payload.partId, event);
    else if (event.type === "message.part_stream_snapshot") latest.set(event.payload.part.id, event);
  }
  if (latest.size === 0) return [...events];
  const runtime = reduceRuntimeEvents(events.map(projectionSafeEvent));
  return events.flatMap((event): ChiliEvent[] => {
    if (event.type !== "message.part_stream_delta" && event.type !== "message.part_stream_snapshot") return [event];
    const partId = event.type === "message.part_stream_delta" ? event.payload.partId : event.payload.part.id;
    if (runtime.committedPartIds[partId]) return [];
    // Preserve a detected gap until a fresh server snapshot can repair it.
    if (runtime.partStreamGaps[partId]) return [event];
    if (latest.get(partId) !== event) return [];
    const entry = runtime.partIndex[partId];
    const part = entry ? runtime.messages[entry.messageId]?.parts[entry.index] : undefined;
    if (!part || (part.type !== "text" && part.type !== "reasoning")) return [event];
    return [{ ...event, type: "message.part_stream_snapshot", payload: { messageId: part.messageId, part: { ...part } } }];
  });
}

function providedDependencyKeys(events: readonly ChiliEvent[]): ReadonlySet<string> {
  const providers = new Set<string>();
  for (const event of events) {
    for (const reference of runtimeEventProvides(event)) {
      providers.add(runtimeEventDependencyKey(reference));
    }
  }
  return providers;
}

function lowWaterRuntimeEventLimits(limits: RuntimeEventLimits): RuntimeEventLimits {
  return {
    maxEvents: Math.max(1, Math.floor(limits.maxEvents * LIVE_WINDOW_LOW_WATER_RATIO)),
    maxBytes: Math.max(2, Math.floor(limits.maxBytes * LIVE_WINDOW_LOW_WATER_RATIO)),
  };
}

function runtimeEventLimitsKey(limits: RuntimeEventLimits): string {
  return `${limits.maxEvents}:${limits.maxBytes}`;
}

function appendWarning(current: string | undefined, warning: string): string {
  if (!current) return warning;
  return current.includes(warning) ? current : `${current}; ${warning}`;
}

function requireRuntimeEventLimits(limits: RuntimeEventLimits): void {
  if (!Number.isSafeInteger(limits.maxEvents) || limits.maxEvents < 1
    || !Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 2) {
    throw new RangeError("Runtime event limits require a positive event count and at least two JSON bytes");
  }
}
