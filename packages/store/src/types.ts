import type {
  RuntimeEvent,
  ForkSessionInput,
  RuntimeModelConfig,
  DelegationPolicy,
  EventEnvelope,
  Message,
  MessageId,
  SessionId,
  ToolCallId,
  ToolCallStatus,
  TurnId,
  ApprovalCard,
  ApprovalId,
  ApprovalClosureReason,
  ApprovalDecisionAction,
  ApprovalScope,
  SessionAgentMetadata,
  PersistedToolPolicy,
  ExecutionIdentity,
  RuntimeInputQueue,
  RuntimeAgentProgress,
  RuntimeStateSnapshot,
  ChiliEvent,
} from "@chili/protocol";
import type { SessionInputAccept, StoredSessionInput } from "./session-inputs.js";

export interface EventQuery {
  /** Omit request audit bodies and program-only results before decoding client projections. */
  compactRequests?: boolean;
  sessionId?: SessionId;
  type?: string;
  afterEventId?: string;
  /** Read events strictly before this durable cursor. */
  beforeEventId?: string;
  limit?: number;
  tail?: boolean;
  /**
   * Bound the UTF-8 JSON bytes returned by this page. A forward page is a
   * continuous prefix; a tail page is a continuous suffix, still in ascending
   * durable order. An oversized first candidate must fail with its cursor;
   * implementations must never silently skip it or decode an unbounded row.
   */
  maxBytes?: number;
}

export interface EventReplayBoundaryQuery {
  sessionId?: SessionId;
  afterEventId?: string;
  /** Maximum count to inspect, including the overflow probe for resume. */
  limit?: number;
  tail?: boolean;
}

export interface EventReplayBoundary {
  /** Cursor immediately before the selected tail, or the supplied resume cursor. */
  afterEventId?: string;
  /** Matching event count, capped at the requested limit. */
  count: number;
}

/** Optional metadata-only replay sizing; never decodes event bodies. */
export interface EventReplayBoundaryStore {
  eventReplayBoundary(query?: EventReplayBoundaryQuery): Promise<EventReplayBoundary>;
}

export class EventPageTooLargeError extends Error {
  override readonly name = "EventPageTooLargeError";

  constructor(readonly eventId: string, readonly bytes: number, readonly maxBytes: number) {
    super(`Event ${eventId} requires ${bytes} bytes, exceeding the ${maxBytes}-byte page budget`);
  }
}

export interface SessionRow {
  id: SessionId;
  cwd: string;
  title?: string;
  preview?: string;
  status: "active" | "archived";
  createdAt: number;
  updatedAt: number;
  agent?: SessionAgentMetadata;
}

export interface StoreForkSessionInput extends ForkSessionInput {
  newSessionId: SessionId;
  defaults?: Pick<RuntimeModelConfig, "modelSelection" | "reasoningLevel" | "serviceTier"> & { delegationPolicy?: DelegationPolicy };
}

export interface CreateChildSessionInput {
  sessionId: SessionId;
  parentSessionId: SessionId;
  name: string;
  cwd: string;
  policy: PersistedToolPolicy;
  identity?: ExecutionIdentity;
  initialInput: Omit<SessionInputAccept, "kind" | "sessionId">;
  maxChildren?: number;
  maxDepth?: number;
  runClaim: SessionRunClaimFence;
}

export interface CreateChildSessionResult {
  session: SessionRow;
  input: StoredSessionInput;
  queue: RuntimeInputQueue;
  events: RuntimeEvent[];
  duplicate?: boolean;
}

export interface AgentSessionStore {
  agentProgress?(sessionId: SessionId): RuntimeAgentProgress | undefined;
  session(sessionId: SessionId): Promise<SessionRow | undefined>;
  childSessions(parentSessionId: SessionId): Promise<SessionRow[]>;
  createChildSession(input: CreateChildSessionInput): Promise<CreateChildSessionResult>;
}

export interface ToolCallRow {
  id: string;
  providerCallId?: string;
  parentCallId?: ToolCallId;
  sessionId?: SessionId;
  turnId?: TurnId;
  toolName: string;
  status: ToolCallStatus;
  input?: unknown;
  output?: string;
  error?: string;
  synthetic?: boolean;
  startedAt: number;
  updatedAt: number;
}

/** A model denial and its one-time correction (design §6.2). The fingerprint never leaves the store. */
export interface DenialCorrectionRow {
  rootSessionId: SessionId;
  deniedCallId: ToolCallId;
  actorSessionId: SessionId;
  toolName: string;
  /** Display-safe action summary for the note (env values already masked). */
  summary: string;
  /** `expired`: new human input arrived, or its turn ended, before it was used; it can be corrected again. */
  status: "denied" | "pending" | "consumed" | "expired";
  approvalId?: ApprovalId;
  consumedByCallId?: ToolCallId;
  /** The trusted note input; only a call in the turn it starts can use the correction. */
  noteSessionId?: SessionId;
  noteInputId?: string;
  createdAt: number;
  correctedAt?: number;
  consumedAt?: number;
}

export type BeginDenialCorrectionResult =
  | { status: "corrected"; row: DenialCorrectionRow; events: RuntimeEvent[] }
  | { status: "replayed"; row: DenialCorrectionRow; events: RuntimeEvent[] }
  | { status: "not_found" | "used"; events: RuntimeEvent[] };

export interface ApprovalRow {
  id: string;
  sessionId?: SessionId;
  callId?: string;
  permission: string;
  patterns: string[];
  maxApprovalScope?: ApprovalScope;
  metadata?: Record<string, unknown>;
  status: "pending" | "resolved";
  decision?: ApprovalDecisionAction;
  feedback?: string;
  createdAt: number;
  resolvedAt?: number;
  /** CAS token; absent for historical records that can never be resolved by a client. */
  revision?: number;
  rootSessionId?: SessionId;
  actorSessionId?: SessionId;
  card?: ApprovalCard;
  closure?: ApprovalClosureReason;
  /** Idempotency key of the winning resolution. */
  resolutionKey?: string;
}

/**
 * A durable runtime claim that must still be owned when a write transaction
 * commits. Every event written under it must have that Session identity.
 */
export interface SessionRunClaimFence {
  sessionId: SessionId;
  claimId: string;
}

/** A durable session-creation claim that must still be owned at commit time. */
export interface SessionCreationClaimFence {
  sessionId: SessionId;
  claimId: string;
}

export interface EventAppendOptions {
  runClaim?: SessionRunClaimFence;
  creationClaim?: SessionCreationClaimFence;
}

export interface EventStore {
  sessionStats?(query: { sessionId: string }): Promise<import("@chili/protocol").SessionUsageStats>;
  conversationOutline?(query: { sessionId: string }): Promise<import("@chili/protocol").ConversationOutline>;
  conversationPage?(query: import("./conversation-history.js").ConversationQuery): Promise<import("@chili/protocol").ConversationPage>;
  historyMessage?(query: import("./conversation-history.js").HistoryMessageQuery): Promise<import("@chili/protocol").HistoryMessage>;
  historyContent?(query: import("./conversation-history.js").HistoryContentQuery): Promise<import("@chili/protocol").HistoryContent>;
  historyTools?(query: import("./conversation-history.js").HistoryToolsQuery): Promise<import("@chili/protocol").HistoryToolPage>;
  /** Acquire control of this root conversation until its Host closes. Reads do not acquire. */
  acquireSessionOwnership?(sessionId: SessionId): boolean;
  /** Check admission without acquiring ownership. Durable mutations check again atomically. */
  assertSessionOwnership?(sessionId: SessionId): void;
  /** Read-only maintenance filter: Host-backed stores repair only their already-owned roots. */
  canRecoverSession?(sessionId: SessionId): boolean;
  inputRecoveryCandidates?(includePending: boolean): Record<"root" | "child", SessionId[]>;
  /** Whether this root or any descendant still needs an interactive approval client. */
  needsApprovalPresence?(rootSessionId: SessionId): boolean;
  append(event: RuntimeEvent, options?: EventAppendOptions): Promise<void>;
  appendMany(events: readonly RuntimeEvent[], options?: EventAppendOptions): Promise<void>;
  /**
   * Return only committed durable records, in strictly increasing storage
   * sequence (including tail queries). afterEventId is exclusive and resolves
   * in the requested Session scope; unknown cursors fail. The sequence and ID
   * of a committed record never change. Pages never omit matching records in
   * the selected prefix/suffix. Notifications are wakeups, not replay data.
   */
  events(query?: EventQuery): Promise<EventEnvelope[]>;
  eventReplayBoundary?(query?: EventReplayBoundaryQuery): Promise<EventReplayBoundary>;
  /** Durable state and watermark from one read transaction, plus current in-memory content when available. */
  runtimeSnapshot?(query?: { sessionId?: SessionId; maxBytes?: number; controlsOnly?: boolean }): Promise<RuntimeStateSnapshot>;
  /**
   * Synchronously capture complete, uncommitted text/reasoning from this process.
   * Subscribe before calling this method so subsequent deltas cannot fall into
   * an asynchronous gap. Returned snapshots never advance the durable cursor.
   */
  processSnapshot?(sessionId?: SessionId): Extract<ChiliEvent, { type: "process.snapshot" }>;
  activeMessageParts?(query?: { sessionId?: SessionId; maxBytes?: number }): ChiliEvent[];
  session?(sessionId: SessionId): Promise<SessionRow | undefined>;
  sessions(): Promise<SessionRow[]>;
  /** Copy a settled root's history and provenance in one write transaction. */
  forkSession?(input: StoreForkSessionInput): Promise<{ session: SessionRow; events: RuntimeEvent[] }>;
  /** Atomically remove a conversation and all descendants, rejecting live runtime claims. */
  deleteSession?(sessionId: SessionId, options?: { sessionAccess?: "root" | "child" }): Promise<SessionId[]>;
  messages(sessionId: SessionId): Promise<Message[]>;
  /** Message role/text never establishes provenance; consult its durable accepted input. */
  sessionInputForMessage?(sessionId: SessionId, messageId: MessageId): StoredSessionInput | undefined;
  /** Durable queue revision also covers accepted inputs not yet promoted to messages. */
  sessionInputQueue?(sessionId: SessionId): RuntimeInputQueue;
  pendingApprovals(sessionId?: SessionId, limit?: number): Promise<ApprovalRow[]>;
  /** Read one approval record, pending or resolved, for idempotent replays. */
  approval?(approvalId: string): Promise<ApprovalRow | undefined>;
}

/** Optional append receipts used by wrappers to suppress idempotent no-ops. */
export interface EventCommitAwareStore {
  appendCommitted(event: RuntimeEvent, options?: EventAppendOptions): Promise<boolean>;
  appendManyCommitted(
    events: readonly RuntimeEvent[],
    options?: EventAppendOptions,
  ): Promise<readonly RuntimeEvent[]>;
}

export interface StaleTurnRecoveryInput {
  /** Revisit unfinished sessions and lifecycle changes since the last successful pass. */
  incremental?: boolean;
  staleBefore: number;
  createId: (prefix: string) => string;
  now?: number;
  status?: "failed" | "cancelled";
  reason?: string;
}

/** Optional atomic recovery capability for stores with durable turn state. */
export interface StaleTurnRecoveryStore {
  reconcileStaleTurns(input: StaleTurnRecoveryInput): Promise<RuntimeEvent[]>;
}

export interface EventMirror {
  write(event: RuntimeEvent): Promise<void>;
  /** Remove session-specific exports using metadata captured before their durable deletion. */
  deleteSessions?(sessions: readonly SessionRow[]): Promise<void>;
}
