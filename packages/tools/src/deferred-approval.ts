import {
  APPROVAL_LIMITS,
  normalizeApprovalFeedback,
  parseApprovalCard,
  parseRuntimeIdentifier,
  type ApprovalCard,
  type ApprovalClosureReason,
  type ApprovalId,
  type RuntimeEvent,
  type SessionId,
  type TimestampMs,
} from "@chili/protocol";
import type {
  HumanApprovalAction,
  HumanApprovalBroker,
  HumanApprovalDecision,
  HumanApprovalOutcome,
  HumanApprovalRequest,
} from "./approval-broker.js";
import type { ToolEventSink } from "./types.js";

/** Returned when the request-approval mode has nobody who can decide (design §6.1). */
export const NO_INTERACTIVE_APPROVAL_CLIENT_REASON = "需要人工审批，当前没有可交互的客户端";

const DEFAULT_MAX_PENDING_APPROVALS = 128;
const DEFAULT_DETACH_GRACE_MS = 30_000;
const DEFAULT_SETTLED_HISTORY = 1_024;

const CLOSURE_FEEDBACK: Record<ApprovalClosureReason, string> = {
  cancelled: "Approval closed because the call was cancelled.",
  unavailable: "Approval closed because no interactive client remained to decide.",
  session_closed: "Approval closed because the conversation was closed.",
  host_closed: "Approval closed because the host shut down.",
  interrupted: "Approval closed because its execution was interrupted.",
};

export interface DeferredApprovalQueueOptions {
  /** Persists `approval.requested` / `approval.resolved`; the store enforces revision CAS. */
  events: ToolEventSink;
  createId?: (prefix: string) => string;
  now?: () => number;
  maxPending?: number;
  /**
   * How long pending approvals of a root stay open after its last interactive
   * client detaches (SSE reconnects are normal). Then they close as unavailable.
   */
  detachGraceMs?: number;
  /** Settled approvals remembered for idempotent replays and precise conflicts. */
  settledHistory?: number;
}

/** A request as clients see it: the broker contract plus its CAS revision. */
export interface PendingHumanApproval extends HumanApprovalRequest {
  readonly revision: number;
  readonly createdAt: number;
}

export interface HumanApprovalClosedNotice {
  approvalId: string;
  rootSessionId: SessionId;
  /** Present when a client decided; absent when the approval closed without a decision. */
  decision?: HumanApprovalDecision;
  closure?: ApprovalClosureReason;
}

/**
 * An interactive client declares that it can render cards and decide for one
 * root conversation. Only attached roots receive pending approvals; every other
 * root gets `unavailable` immediately.
 */
export interface ApprovalClientRegistration {
  rootSessionId: SessionId;
  /** The UI type, e.g. "cli", "tui", "desktop". */
  kind?: string;
  /**
   * The client shows cards to a person who can decide. Only such clients make
   * request-approval cards decidable; a background connection never does.
   */
  interactive: boolean;
  /**
   * Remote clients must prove liveness: without a `heartbeat` within this many
   * milliseconds the client stops counting as interactive (it is detached).
   */
  heartbeatTimeoutMs?: number;
  /** In-process clients receive cards directly; remote clients read the event stream. */
  onRequest?(approval: PendingHumanApproval): void;
  onClosed?(notice: HumanApprovalClosedNotice): void;
}

export interface ApprovalClientHandle {
  readonly id: string;
  detach(): void;
  /** Liveness proof of a remote client; false once it was detached (attach again). */
  heartbeat(): boolean;
}

export interface ResolveHumanApprovalInput {
  /** Root conversation the resolving client has write access to. */
  rootSessionId: SessionId;
  approvalId: string;
  /** The revision the client rendered. */
  revision: number;
  action: HumanApprovalAction;
  feedback?: string;
  idempotencyKey?: string;
}

export type ResolveHumanApprovalResult =
  | { status: "resolved" | "replayed"; approvalId: string; decision: HumanApprovalDecision; revision: number }
  | { status: "not_found"; approvalId: string; message: string }
  | {
    status: "conflict";
    approvalId: string;
    reason: "already_resolved" | "closed" | "revision_mismatch" | "in_progress";
    message: string;
    revision?: number;
  }
  | { status: "invalid"; approvalId: string; message: string }
  | { status: "forbidden"; approvalId: string; message: string };

/** The approval ended without a decision (session or host closed); the call must not run. */
export class HumanApprovalClosedError extends Error {
  override readonly name = "HumanApprovalClosedError";
  constructor(readonly closure: ApprovalClosureReason, message = CLOSURE_FEEDBACK[closure]) {
    super(message);
  }
}

type EntryState = "announcing" | "pending" | "resolving" | "closing";

interface Entry {
  approval: PendingHumanApproval;
  card: ApprovalCard;
  state: EntryState;
  signal: AbortSignal;
  onAbort: () => void;
  settle(outcome: HumanApprovalOutcome): void;
  fail(error: unknown): void;
  /** A closure requested while the request event was still being written. */
  deferredClosure?: ApprovalClosureReason;
  resolving?: { key?: string; promise: Promise<ResolveHumanApprovalResult> };
}

interface SettledApproval {
  rootSessionId: SessionId;
  /** Revision of the resolved record. */
  revision: number;
  decision?: HumanApprovalDecision;
  closure?: ApprovalClosureReason;
  key?: string;
}

/**
 * In-process rendezvous between the host execution gate and interactive
 * clients (design §6.1). Persists every transition, resolves each approval at
 * most once, and closes what nobody can decide.
 */
export class DeferredApprovalQueue implements HumanApprovalBroker {
  private readonly entries = new Map<string, Entry>();
  private readonly settled = new Map<string, SettledApproval>();
  private readonly clients = new Map<SessionId, Map<string, ApprovalClientRegistration>>();
  private readonly graceTimers = new Map<SessionId, ReturnType<typeof setTimeout>>();
  private readonly heartbeats = new Map<string, () => boolean>();
  private readonly createId: (prefix: string) => string;
  private readonly now: () => number;
  private readonly maxPending: number;
  private readonly detachGraceMs: number;
  private readonly settledHistory: number;
  private closed = false;

  constructor(private readonly options: DeferredApprovalQueueOptions) {
    this.createId = options.createId ?? ((prefix) => `${prefix}_${crypto.randomUUID()}`);
    this.now = options.now ?? Date.now;
    this.maxPending = positiveInteger(options.maxPending ?? DEFAULT_MAX_PENDING_APPROVALS, "maxPending");
    const grace = options.detachGraceMs ?? DEFAULT_DETACH_GRACE_MS;
    if (!(grace >= 0)) throw new TypeError("detachGraceMs must be non-negative");
    this.detachGraceMs = grace;
    this.settledHistory = positiveInteger(options.settledHistory ?? DEFAULT_SETTLED_HISTORY, "settledHistory");
  }

  /** True when at least one live, interactive client is attached to this root conversation. */
  hasInteractiveClient(rootSessionId: SessionId): boolean {
    return [...(this.clients.get(rootSessionId)?.values() ?? [])].some((registration) => registration.interactive === true);
  }

  /** Liveness proof of a remote client by id; false when no such client is attached (it must attach again). */
  heartbeatClient(input: { rootSessionId: SessionId; clientId: string }): boolean {
    return this.heartbeats.get(`${input.rootSessionId}\0${input.clientId}`)?.() ?? false;
  }

  attachClient(registration: ApprovalClientRegistration): ApprovalClientHandle {
    if (this.closed) throw new Error("Approval queue is closed");
    const rootSessionId = parseRuntimeIdentifier(registration.rootSessionId, "rootSessionId") as SessionId;
    const id = this.createId("approval_client");
    let roots = this.clients.get(rootSessionId);
    if (!roots) this.clients.set(rootSessionId, roots = new Map());
    roots.set(id, registration);
    const interactive = registration.interactive === true;
    if (interactive) {
      this.cancelGrace(rootSessionId);
      for (const entry of this.entries.values()) {
        if (entry.state === "pending" && entry.approval.rootSessionId === rootSessionId) {
          notify(() => registration.onRequest?.(cloneApproval(entry.approval)));
        }
      }
    }
    let attached = true;
    let liveness: ReturnType<typeof setTimeout> | undefined;
    const detach = (): void => {
      if (!attached) return;
      attached = false;
      if (liveness) clearTimeout(liveness);
      this.heartbeats.delete(`${rootSessionId}\0${id}`);
      const current = this.clients.get(rootSessionId);
      current?.delete(id);
      if (current && current.size === 0) this.clients.delete(rootSessionId);
      // Pending cards close once no live interactive client can decide them.
      if (!this.hasInteractiveClient(rootSessionId)) this.scheduleGrace(rootSessionId);
    };
    const timeout = registration.heartbeatTimeoutMs;
    const beat = (): boolean => {
      if (!attached) return false;
      if (timeout !== undefined) {
        if (liveness) clearTimeout(liveness);
        // A silent client stops counting as interactive: it is detached like a closed connection.
        liveness = setTimeout(detach, Math.max(1, timeout));
        (liveness as { unref?: () => void }).unref?.();
      }
      return true;
    };
    beat();
    this.heartbeats.set(`${rootSessionId}\0${id}`, beat);
    return { id, detach, heartbeat: beat };
  }

  /** Decidable approvals, oldest first. */
  list(input: { rootSessionId?: SessionId } = {}): PendingHumanApproval[] {
    return [...this.entries.values()]
      .filter((entry) => entry.state === "pending"
        && (input.rootSessionId === undefined || entry.approval.rootSessionId === input.rootSessionId))
      .map((entry) => cloneApproval(entry.approval));
  }

  request(request: HumanApprovalRequest, signal: AbortSignal): Promise<HumanApprovalOutcome> {
    let card: ApprovalCard;
    let approvalId: string;
    try {
      approvalId = parseRuntimeIdentifier(request.approvalId, "approvalId");
      parseRuntimeIdentifier(request.callId, "callId");
      card = approvalCard(request);
    } catch (error) {
      return Promise.reject(error);
    }
    if (signal.aborted) return Promise.reject(abortReason(signal));
    if (this.closed) return Promise.reject(new HumanApprovalClosedError("host_closed"));
    if (this.entries.has(approvalId) || this.settled.has(approvalId)) {
      return Promise.reject(new Error(`Approval is already registered: ${approvalId}`));
    }
    if (!this.hasInteractiveClient(card.rootSessionId)) {
      return Promise.resolve({ status: "unavailable", reason: NO_INTERACTIVE_APPROVAL_CLIENT_REASON });
    }
    if (this.entries.size >= this.maxPending) {
      return Promise.reject(new Error(`Approval queue capacity exceeded (${this.maxPending})`));
    }
    const approval: PendingHumanApproval = Object.freeze({
      ...request,
      approvalId,
      grants: Object.freeze(card.grants.map((grant) => Object.freeze({ ...grant }))),
      options: Object.freeze([...card.options]),
      revision: 1,
      createdAt: this.now(),
    });
    return new Promise<HumanApprovalOutcome>((resolve, reject) => {
      const entry: Entry = {
        approval,
        card,
        state: "announcing",
        signal,
        settle: resolve,
        fail: reject,
        onAbort: () => {
          if (entry.state === "announcing") entry.deferredClosure ??= "cancelled";
          else if (entry.state === "pending") void this.close(entry, "cancelled");
          // `resolving`: the commit path rechecks the signal before consuming.
        },
      };
      this.entries.set(approvalId, entry);
      signal.addEventListener("abort", entry.onAbort, { once: true });
      void this.announce(entry);
    });
  }

  async resolve(input: ResolveHumanApprovalInput): Promise<ResolveHumanApprovalResult> {
    const approvalId = input.approvalId;
    const entry = this.entries.get(approvalId);
    if (!entry || entry.state === "announcing") {
      const settled = this.settled.get(approvalId);
      if (!settled) return { status: "not_found", approvalId, message: `Approval is not pending on this host: ${approvalId}` };
      if (settled.rootSessionId !== input.rootSessionId) return forbidden(approvalId);
      if (settled.decision && input.idempotencyKey !== undefined && settled.key === input.idempotencyKey) {
        return { status: "replayed", approvalId, decision: { ...settled.decision }, revision: settled.revision };
      }
      return settled.decision
        ? { status: "conflict", approvalId, reason: "already_resolved", revision: settled.revision,
          message: `Approval was already resolved (${settled.decision.action}).` }
        : { status: "conflict", approvalId, reason: "closed", revision: settled.revision,
          message: CLOSURE_FEEDBACK[settled.closure ?? "interrupted"] };
    }
    if (entry.approval.rootSessionId !== input.rootSessionId) return forbidden(approvalId);
    if (entry.state === "resolving") {
      if (input.idempotencyKey !== undefined && entry.resolving?.key === input.idempotencyKey) {
        const result = await entry.resolving.promise;
        return result.status === "resolved" ? { ...result, status: "replayed" } : result;
      }
      return { status: "conflict", approvalId, reason: "in_progress", revision: entry.approval.revision,
        message: "Another client is resolving this approval." };
    }
    if (entry.state === "closing") {
      return { status: "conflict", approvalId, reason: "closed", revision: entry.approval.revision, message: "Approval is closing." };
    }
    if (input.revision !== entry.approval.revision) {
      return { status: "conflict", approvalId, reason: "revision_mismatch", revision: entry.approval.revision,
        message: `Approval revision ${input.revision} is stale; current revision is ${entry.approval.revision}.` };
    }
    if (!entry.approval.options.includes(input.action)) {
      return { status: "invalid", approvalId, message: `Action ${String(input.action)} is not offered by this approval.` };
    }
    if (input.feedback !== undefined && input.feedback.length > APPROVAL_LIMITS.feedbackChars) {
      return { status: "invalid", approvalId, message: `Feedback must not exceed ${APPROVAL_LIMITS.feedbackChars} characters.` };
    }
    const feedback = normalizeApprovalFeedback(input.action, input.feedback);
    if (input.action === "deny_with_feedback" && feedback === undefined) {
      return { status: "invalid", approvalId, message: "deny_with_feedback requires non-empty feedback." };
    }
    const decision: HumanApprovalDecision = { action: input.action, ...(feedback === undefined ? {} : { feedback }) };
    entry.state = "resolving";
    const promise = this.commitDecision(entry, decision, input.idempotencyKey);
    entry.resolving = { ...(input.idempotencyKey === undefined ? {} : { key: input.idempotencyKey }), promise };
    return promise;
  }

  /** Close every pending approval raised in, or decided by, this session (archive, delete, stop). */
  async closeSession(sessionId: SessionId, closure: ApprovalClosureReason = "session_closed"): Promise<void> {
    await Promise.all([...this.entries.values()]
      .filter((entry) => entry.approval.rootSessionId === sessionId || entry.approval.actorSessionId === sessionId)
      .map((entry) => this.requestClosure(entry, closure)));
  }

  /** Close everything and refuse new requests; used when the host shuts down. */
  async closeAll(closure: ApprovalClosureReason = "host_closed"): Promise<void> {
    this.closed = true;
    for (const timer of this.graceTimers.values()) clearTimeout(timer);
    this.graceTimers.clear();
    await Promise.all([...this.entries.values()].map((entry) => this.requestClosure(entry, closure)));
  }

  private requestClosure(entry: Entry, closure: ApprovalClosureReason): Promise<void> {
    if (entry.state === "announcing") {
      entry.deferredClosure ??= closure;
      return Promise.resolve();
    }
    if (entry.state === "pending") return this.close(entry, closure);
    return Promise.resolve();
  }

  private async announce(entry: Entry): Promise<void> {
    const { approval, card } = entry;
    try {
      await this.options.events.publish({
        id: this.createId("event"),
        type: "approval.requested",
        time: approval.createdAt as TimestampMs,
        sessionId: approval.actorSessionId,
        payload: {
          approvalId: approval.approvalId as ApprovalId,
          callId: approval.callId,
          permission: approval.toolName,
          patterns: [],
          revision: approval.revision,
          card,
        },
      } satisfies RuntimeEvent);
    } catch (error) {
      this.entries.delete(approval.approvalId);
      entry.signal.removeEventListener("abort", entry.onAbort);
      entry.fail(error);
      return;
    }
    entry.state = "pending";
    if (entry.deferredClosure) {
      await this.close(entry, entry.deferredClosure);
      return;
    }
    for (const client of this.clients.get(approval.rootSessionId)?.values() ?? []) {
      notify(() => client.onRequest?.(cloneApproval(approval)));
    }
    // The last client may have detached while the request was being written.
    if (!this.hasInteractiveClient(approval.rootSessionId)) this.scheduleGrace(approval.rootSessionId);
  }

  private async commitDecision(entry: Entry, decision: HumanApprovalDecision, key?: string): Promise<ResolveHumanApprovalResult> {
    const { approval } = entry;
    try {
      await this.options.events.publish({
        id: this.createId("event"),
        type: "approval.resolved",
        time: this.now() as TimestampMs,
        sessionId: approval.actorSessionId,
        payload: {
          approvalId: approval.approvalId as ApprovalId,
          decision: decision.action,
          ...(decision.feedback === undefined ? {} : { feedback: decision.feedback }),
          revision: approval.revision,
          ...(key === undefined ? {} : { requestKey: key }),
        },
      } satisfies RuntimeEvent);
    } catch (error) {
      if (isApprovalStateConflict(error)) {
        // The durable record left this revision elsewhere (another host or
        // recovery). Whatever happened there, this waiter can no longer run.
        this.finalize(entry, { closure: "interrupted" });
        entry.fail(new HumanApprovalClosedError("interrupted", "Approval was closed outside this host."));
        return { status: "conflict", approvalId: approval.approvalId, reason: "closed", message: "Approval was closed outside this host." };
      }
      // Nothing was written; the card stays decidable and the client may retry.
      entry.state = "pending";
      delete entry.resolving;
      if (entry.signal.aborted) void this.close(entry, "cancelled");
      else if (entry.deferredClosure) void this.close(entry, entry.deferredClosure);
      throw error;
    }
    this.finalize(entry, { decision, ...(key === undefined ? {} : { key }) });
    // Consumption point: a cancelled call never consumes a decision that raced it.
    if (entry.signal.aborted) entry.fail(abortReason(entry.signal));
    else entry.settle({ status: "decided", decision: { ...decision } });
    return { status: "resolved", approvalId: approval.approvalId, decision: { ...decision }, revision: approval.revision + 1 };
  }

  private async close(entry: Entry, closure: ApprovalClosureReason): Promise<void> {
    if (entry.state !== "pending") return;
    entry.state = "closing";
    const { approval } = entry;
    try {
      await this.options.events.publish({
        id: this.createId("event"),
        type: "approval.resolved",
        time: this.now() as TimestampMs,
        sessionId: approval.actorSessionId,
        payload: {
          approvalId: approval.approvalId as ApprovalId,
          decision: "deny",
          feedback: CLOSURE_FEEDBACK[closure],
          revision: approval.revision,
          closure,
        },
      } satisfies RuntimeEvent);
    } catch {
      // A conflict means the record is already closed durably; any other write
      // failure leaves a pending row for recovery. Either way the waiter ends.
    }
    this.finalize(entry, { closure });
    if (closure === "unavailable") entry.settle({ status: "unavailable", reason: NO_INTERACTIVE_APPROVAL_CLIENT_REASON });
    else if (closure === "cancelled") entry.fail(abortReason(entry.signal));
    else entry.fail(new HumanApprovalClosedError(closure));
  }

  private finalize(entry: Entry, outcome: { decision?: HumanApprovalDecision; closure?: ApprovalClosureReason; key?: string }): void {
    const { approval } = entry;
    this.entries.delete(approval.approvalId);
    entry.signal.removeEventListener("abort", entry.onAbort);
    this.settled.set(approval.approvalId, {
      rootSessionId: approval.rootSessionId,
      revision: approval.revision + 1,
      ...outcome,
    });
    while (this.settled.size > this.settledHistory) {
      const oldest = this.settled.keys().next().value;
      if (oldest === undefined) break;
      this.settled.delete(oldest);
    }
    const notice: HumanApprovalClosedNotice = {
      approvalId: approval.approvalId,
      rootSessionId: approval.rootSessionId,
      ...(outcome.decision ? { decision: { ...outcome.decision } } : {}),
      ...(outcome.closure ? { closure: outcome.closure } : {}),
    };
    for (const client of this.clients.get(approval.rootSessionId)?.values() ?? []) {
      notify(() => client.onClosed?.(notice));
    }
  }

  private scheduleGrace(rootSessionId: SessionId): void {
    if (this.graceTimers.has(rootSessionId) || this.hasInteractiveClient(rootSessionId)) return;
    if (![...this.entries.values()].some((entry) => entry.approval.rootSessionId === rootSessionId)) return;
    if (!Number.isFinite(this.detachGraceMs)) return;
    const timer = setTimeout(() => {
      this.graceTimers.delete(rootSessionId);
      if (this.hasInteractiveClient(rootSessionId)) return;
      void Promise.all([...this.entries.values()]
        .filter((entry) => entry.approval.rootSessionId === rootSessionId)
        .map((entry) => this.requestClosure(entry, "unavailable")));
    }, this.detachGraceMs);
    (timer as { unref?: () => void }).unref?.();
    this.graceTimers.set(rootSessionId, timer);
  }

  private cancelGrace(rootSessionId: SessionId): void {
    const timer = this.graceTimers.get(rootSessionId);
    if (!timer) return;
    clearTimeout(timer);
    this.graceTimers.delete(rootSessionId);
  }
}

function approvalCard(request: HumanApprovalRequest): ApprovalCard {
  return parseApprovalCard({
    rootSessionId: request.rootSessionId,
    rootTurnId: request.rootTurnId,
    actorSessionId: request.actorSessionId,
    ...(request.actorLabel === undefined ? {} : { actorLabel: request.actorLabel }),
    toolName: request.toolName,
    action: request.action,
    cwd: request.cwd,
    background: request.background,
    ...(request.justification === undefined ? {} : { justification: request.justification }),
    grants: request.grants.map((grant) => ({ kind: grant.kind, label: grant.label })),
    options: [...request.options],
    planDigest: request.planDigest,
  }, "approval");
}

function cloneApproval(approval: PendingHumanApproval): PendingHumanApproval {
  return { ...approval, grants: approval.grants.map((grant) => ({ ...grant })), options: [...approval.options] };
}

function forbidden(approvalId: string): ResolveHumanApprovalResult {
  return { status: "forbidden", approvalId, message: "Approval belongs to another conversation." };
}

function notify(callback: () => void): void {
  try {
    callback();
  } catch {
    // A faulty client must not break the broker or other clients.
  }
}

function isApprovalStateConflict(error: unknown): boolean {
  return error instanceof Error && error.name === "ApprovalStateConflictError";
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("Approval aborted");
  error.name = "AbortError";
  return error;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer`);
  return value;
}
