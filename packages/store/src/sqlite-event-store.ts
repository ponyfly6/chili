import { readAgentProgress } from "./agent-progress.js";
import { Database } from "bun:sqlite";
import { SessionUsageReader } from "./session-usage.js";
import { ConversationHistoryReader, type ConversationQuery, type HistoryMessageQuery, type HistoryContentQuery, type HistoryToolsQuery } from "./conversation-history.js";
import { ForkIdentities, FORK_HISTORY_TYPES, type ForkHistoryEvent } from "./session-fork.js";
import { hostOwnerBlockingPid } from "./host-owner.js";
import { StoredContentCodec } from "./content-store.js";
import { SessionInputConflictError, SessionInputRepository, type SessionInputMutation, type SessionInputMutationOptions, type SessionInputMutationResult } from "./session-inputs.js";
import type {
  ApprovalId,
  ApprovalEvent,
  RuntimeEvent,
  EventEnvelope,
  Message,
  MessageId,
  MessageEvent,
  MessagePart,
  SessionId,
  SessionEvent,
  TimestampMs,
  ToolEvent,
  ToolCallId,
  ToolCallStatus,
  TurnId,
} from "@chili/protocol";
import {
  isTransientEvent,
  normalizeSessionTitle,
  SESSION_TITLE_MAX_CHARS,
  parseSessionAgentMetadata,
  toolErrorSummary,
  ROOT_AGENT_PATH,
} from "@chili/protocol";
import { decodeJson, encodeJson } from "./json.js";
import { SQLITE_SCHEMA } from "./schema.js";
import { EventPageTooLargeError } from "./types.js";
import { readRuntimeStateSnapshot } from "./runtime-snapshot.js";
import {
  sqliteJournalPolicy,
  type SqliteJournalMode,
} from "./sqlite-journal-policy.js";
import type {
  ApprovalRow,
  BeginDenialCorrectionResult,
  DenialCorrectionRow,
  EventAppendOptions,
  EventCommitAwareStore,
  EventMirror,
  EventQuery,
  EventReplayBoundary,
  EventReplayBoundaryQuery,
  EventStore,
  StoreForkSessionInput,
  SessionRow,
  CreateChildSessionInput,
  CreateChildSessionResult,
  SessionCreationClaimFence,
  SessionRunClaimFence,
  StaleTurnRecoveryInput,
  StaleTurnRecoveryStore,
} from "./types.js";

interface StoredEventRow {
  seq: number;
  id: string;
  type: string;
  time: number;
  session_id: string | null;
  payload_json: string;
  content_version: number;
}

interface MessageRow {
  id: string;
  session_id: string;
  turn_id: string | null;
  role: "system" | "user" | "assistant" | "tool";
  parent_id: string | null;
  created_at: number;
}

interface PartRow {
  data_json: string;
  content_version: number;
  delta_event_seq: number;
}

interface PendingPartDeltaRow {
  seq: number;
  part_id: string;
  payload_json: string;
}

export const SQLITE_WAL_AUTO_CHECKPOINT_PAGES = 256;
export const SQLITE_JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;
/** Never ask SQLite's JSON functions to parse an unbounded audit row. */
const MAX_BOUNDED_COMPACTION_SOURCE_BYTES = 16 * 1024 * 1024;

export class SqliteJournalModeError extends Error {
  override readonly name = "SqliteJournalModeError";

  constructor(
    readonly sqliteVersion: string,
    readonly requestedMode: SqliteJournalMode,
    readonly actualMode: string,
    cause?: unknown,
  ) {
    super(
      `SQLite ${sqliteVersion} requires journal_mode=${requestedMode.toUpperCase()} for Chili, `
      + `but the database remained in journal_mode=${actualMode.toUpperCase()}`,
      cause === undefined ? undefined : { cause },
    );
  }
}

export class UnknownEventCursorError extends Error {
  override readonly name = "UnknownEventCursorError";

  constructor(readonly eventId: string) {
    super(`Unknown event cursor: ${eventId}`);
  }
}

export class SessionCwdConflictError extends Error {
  override readonly name = "SessionCwdConflictError";

  constructor(
    readonly sessionId: SessionId,
    readonly existingCwd: string,
    readonly requestedCwd: string,
  ) {
    super(
      `Session ${sessionId} already exists with cwd ${existingCwd}; cannot recreate it with cwd ${requestedCwd}`,
    );
  }
}

export class SessionAlreadyExistsError extends Error {
  override readonly name = "SessionAlreadyExistsError";

  constructor(
    readonly sessionId: SessionId,
    readonly existingCwd: string,
    readonly requestedCwd: string,
  ) {
    super(`Session ${sessionId} already exists with cwd ${existingCwd}`);
  }
}

export class SessionAccessError extends Error {
  override readonly name = "SessionAccessError";

  constructor(readonly sessionId: SessionId) {
    super(`Session ${sessionId} is not available for this runtime access`);
  }
}

export class SessionCreationClaimConflictError extends Error {
  override readonly name = "SessionCreationClaimConflictError";

  constructor(readonly sessionId: SessionId) {
    super(`Session ${sessionId} creation claim is not owned by this store connection`);
  }
}

export class SessionRunClaimConflictError extends Error {
  override readonly name = "SessionRunClaimConflictError";

  constructor(readonly sessionId: SessionId) {
    super(`Session ${sessionId} has an active runtime claim`);
  }
}

/** A resolution named a revision that is no longer pending; nothing was written. */
export class ApprovalStateConflictError extends Error {
  override readonly name = "ApprovalStateConflictError";

  constructor(readonly approvalId: string, readonly revision: number) {
    super(`Approval ${approvalId} revision ${revision} is no longer pending`);
  }
}

export class SessionStateConflictError extends Error {
  override readonly name = "SessionStateConflictError";

  constructor(readonly sessionId: SessionId, readonly status?: string) {
    super(status
      ? `Session ${sessionId} is not active (${status})`
      : `Session ${sessionId} does not exist`);
  }
}

export class HostSessionOwnerConflictError extends Error {
  override readonly name = "HostSessionOwnerConflictError";
  constructor(readonly sessionId: SessionId, readonly rootSessionId: SessionId, readonly ownerPid: number) {
    super(`Session ${rootSessionId} is owned by another Host (PID ${ownerPid}); close that Host before resuming it.`);
  }
}

export interface SqliteEventStoreOptions {
  hostOwnerToken?: string;
  mirror?: EventMirror;
  onMirrorError?: (error: unknown, event: RuntimeEvent) => void;
  onSessionDeleteCleanupError?: (error: unknown, sessions: readonly SessionRow[]) => void;
  busyTimeoutMs?: number;
  writeRetryAttempts?: number;
}

export class SqliteEventStore
  implements
    EventStore,
    EventCommitAwareStore,
    StaleTurnRecoveryStore
{
  private readonly db: Database;
  private readonly content: StoredContentCodec;
  private readonly usage: SessionUsageReader;
  private readonly ownedCreationClaims = new Map<SessionId, string>();
  private recoveryCursor?: { seq: number; unfinished: SessionId[]; ownedWork: boolean };
  private readonly ownedRunClaims = new Map<SessionId, string>();
  private readonly journalMode: string;
  private closed = false;
  private readonly inputs: SessionInputRepository;
  private mirrorOperations: Promise<void> = Promise.resolve();

  constructor(path = ".chili/chili.sqlite", private readonly options: SqliteEventStoreOptions = {}) {
    this.content = new StoredContentCodec(path);
    this.db = new Database(path, { create: true, strict: true });
    this.usage = new SessionUsageReader(this.db);
    try {
      this.db.exec(`pragma busy_timeout = ${Math.max(0, Math.trunc(options.busyTimeoutMs ?? 10_000))}`);
      const sqliteVersion = this.db
        .query<{ version: string }, []>("select sqlite_version() as version")
        .get()?.version ?? "unknown";
      const policy = sqliteJournalPolicy(sqliteVersion);
      this.journalMode = configureSqliteJournalMode(this.db, policy.journalMode, sqliteVersion);
      this.db.exec("pragma synchronous = FULL");
      if (this.journalMode === "wal") {
        this.db.exec(`pragma wal_autocheckpoint = ${SQLITE_WAL_AUTO_CHECKPOINT_PAGES}`);
      }
      this.db.exec(`pragma journal_size_limit = ${SQLITE_JOURNAL_SIZE_LIMIT_BYTES}`);
      this.db.exec("pragma foreign_keys = ON");
      for (const statement of SQLITE_SCHEMA) this.db.exec(statement);
      for (const [table, columns] of Object.entries({
        events: { payload_bytes: "integer", compact_payload_bytes: "integer", content_version: "integer not null default 0" },
        message_parts: { content_version: "integer not null default 0" },
        tool_calls: { input_content_version: "integer not null default 0", output_content_version: "integer not null default 0", display_subject: "text", display_error: "text", review_denial_source: "text", read_only: "integer", denial_kind: "text" },
        session_dispatch: { notice_runs: "integer not null default 0" },
        session_inputs: { content_version: "integer not null default 0", read_at: "integer", parent_input_id: "text" },
        approvals: {
          root_session_id: "text",
          actor_session_id: "text",
          revision: "integer not null default 0",
          card_json: "text",
          closure: "text",
          resolution_key: "text",
        },
      })) {
        const existing = new Set(this.db.query<{ name: string }, []>(`pragma table_info(${table})`).all().map((column) => column.name));
        for (const [column, definition] of Object.entries(columns)) {
          if (!existing.has(column)) this.db.exec(`alter table ${table} add column ${column} ${definition}`);
        }
      }
      this.db.exec("create index if not exists approvals_root_status_idx on approvals(root_session_id, status)");
      this.inputs = new SessionInputRepository(this.db, {
        content: this.content,
        commit: (events, fence) => { this.writeTransactionEvents(events, fence); },
        claim: (input) => this.claimSessionRun(input),
        forgetClaim: (sessionId, claimId) => {
          if (this.ownedRunClaims.get(sessionId) === claimId) this.ownedRunClaims.delete(sessionId);
        },
        assertSession: (sessionId, options) => {
          const session = this.db.query<{ status: string; parent_session_id: string | null }, [string]>("select status, parent_session_id from sessions where id = ?").get(sessionId);
          if (session && !!session.parent_session_id !== (options.sessionAccess === "child")) {
            throw new SessionAccessError(sessionId);
          }
          if (!session || session.status !== "active") throw new SessionStateConflictError(sessionId, session?.status);
          this.acquireSessionOwnershipInTransaction(sessionId);
        },
        retry: (operation) => this.runWithWriteRetry(operation),
      });
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // Preserve the initialization error that explains why the store is unavailable.
      }
      throw error;
    }
  }

  acquireSessionOwnership(sessionId: SessionId): boolean {
    if (!this.options.hostOwnerToken) return false;
    return this.runWithWriteRetry(() => this.db.transaction(() => this.acquireSessionOwnershipInTransaction(sessionId)).immediate());
  }

  assertSessionOwnership(sessionId: SessionId): void {
    if (!this.options.hostOwnerToken) return;
    this.assertRegisteredHost();
    // Leave missing-session classification to the caller's access admission.
    if (!this.db.query<{ found: number }, [string]>("select 1 as found from sessions where id = ?").get(sessionId)) return;
    const root = this.rootSessionId(sessionId);
    const owner = this.db.query<{ owner_token: string }, [string]>("select owner_token from session_host_owners where root_session_id = ?").get(root);
    if (owner && owner.owner_token !== this.options.hostOwnerToken) {
      const pid = hostOwnerBlockingPid(this.db, owner.owner_token);
      if (pid !== undefined) throw new HostSessionOwnerConflictError(sessionId, root, pid);
    }
  }

  canRecoverSession(sessionId: SessionId): boolean {
    const token = this.options.hostOwnerToken;
    if (!token) return true;
    this.assertRegisteredHost();
    if (!this.db.query<{ found: number }, [string]>("select 1 as found from sessions where id = ?").get(sessionId)) return false;
    const root = this.rootSessionId(sessionId);
    return this.db.query<{ owner_token: string }, [string]>("select owner_token from session_host_owners where root_session_id = ?").get(root)?.owner_token === token;
  }

  private assertRegisteredHost(): void {
    const token = this.options.hostOwnerToken;
    if (token && !this.db.query<{ found: number }, [string]>("select 1 as found from host_owner where token = ?").get(token)) {
      throw new Error("Host registration has been released");
    }
  }

  hasSession(sessionId: SessionId): boolean {
    return this.db.query<{ one: number }, [string]>("select 1 as one from sessions where id = ?").get(sessionId) !== null;
  }

  rootSessionId(sessionId: SessionId, allowMissing = false): SessionId {
    const seen = new Set<SessionId>();
    let current = sessionId;
    for (;;) {
      if (seen.has(current)) throw new Error("Cyclic session ancestry");
      seen.add(current);
      const session = this.db.query<{ parent_session_id: string | null }, [string]>("select parent_session_id from sessions where id = ?").get(current);
      if (!session) {
        if (allowMissing && current === sessionId) return current;
        throw new SessionStateConflictError(current);
      }
      if (!session.parent_session_id) return current;
      current = session.parent_session_id as SessionId;
    }
  }

  private acquireSessionOwnershipInTransaction(sessionId: SessionId, allowMissing = false, parentSessionId?: SessionId): boolean {
    const token = this.options.hostOwnerToken;
    if (!token) return false;
    this.assertRegisteredHost();
    const root = this.rootSessionId(parentSessionId ?? sessionId, allowMissing);
    const owner = this.db.query<{ owner_token: string }, [string]>("select owner_token from session_host_owners where root_session_id = ?").get(root);
    if (owner?.owner_token === token) return false;
    if (owner) {
      const pid = hostOwnerBlockingPid(this.db, owner.owner_token);
      if (pid !== undefined) throw new HostSessionOwnerConflictError(sessionId, root, pid);
      // The old process and every registered guardian have ended. Its leases
      // cannot represent live work, even if their wall-clock expiry is later.
      for (const table of ["session_run_claims", "session_creation_claims"] as const) {
        this.db.query(`with recursive tree(id) as (
          select ? union all select s.id from sessions s join tree on s.parent_session_id = tree.id
        ) delete from ${table} where session_id in (select id from tree)`).run(root);
      }
    }
    this.db.query("insert into session_host_owners(root_session_id, owner_token) values (?, ?) on conflict(root_session_id) do update set owner_token = excluded.owner_token").run(root, token);
    return true;
  }

  close(): void {
    if (this.closed) return;
    try {
      if (this.journalMode === "wal") this.db.exec("pragma wal_checkpoint(TRUNCATE)");
    } finally {
      this.closed = true;
      this.db.close();
    }
  }

  agentProgress(sessionId: SessionId) { return readAgentProgress(this.db, this.content, sessionId); }

  sessionInputQueue(sessionId: SessionId) { return this.inputs.queue(sessionId); }

  sessionInput(sessionId: SessionId, submissionId: string) { return this.inputs.get(sessionId, submissionId); }

  sessionInputById(sessionId: SessionId, inputId: string) { return this.inputs.getById(sessionId, inputId); }

  sessionInputForMessage(sessionId: SessionId, messageId: MessageId) { return this.inputs.forMessage(sessionId, messageId); }

  mutateSessionInputs(input: SessionInputMutation, options?: SessionInputMutationOptions): SessionInputMutationResult {
    const result = this.inputs.mutate(input, options);
    const mirrored = this.writeMirrors(result.events);
    // Mirror failures never change an already committed receipt.
    void mirrored.catch(() => undefined);
    return result;
  }

  async createChildSession(input: CreateChildSessionInput): Promise<CreateChildSessionResult> {
    for (const [name, value] of [["maxChildren", input.maxChildren], ["maxDepth", input.maxDepth]] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new TypeError(`${name} must be a nonnegative safe integer`);
    }
    if (input.runClaim.sessionId !== input.parentSessionId) throw new SessionRunClaimConflictError(input.parentSessionId);
    const transact = this.db.transaction(() => {
      // This is the only cross-Session creation operation. Check the parent's
      // live ownership here without weakening ordinary event write fences.
      this.acquireSessionOwnershipInTransaction(input.parentSessionId);
      this.assertRunClaimFence(input.runClaim, []);
      const parent = this.readSession(input.parentSessionId);
      if (!parent || parent.status !== "active") throw new SessionStateConflictError(input.parentSessionId, parent?.status);
      const agent = parseSessionAgentMetadata({
        parentSessionId: input.parentSessionId,
        name: input.name,
        path: `${parent.agent?.path ?? ROOT_AGENT_PATH}/${input.name}`,
        policy: input.policy,
      });
      const existing = this.readSession(input.sessionId);
      if (existing) {
        if (existing.cwd !== input.cwd || encodeJson(existing.agent) !== encodeJson(agent)) {
          throw new SessionInputConflictError("Agent Session ID already belongs to a different creation");
        }
        const initial = this.inputs.get(existing.id, input.initialInput.submissionId);
        if (!initial || initial.inputId !== input.initialInput.inputId
          || initial.identity !== (input.initialInput.identity ?? input.initialInput.payload)
          || initial.mode !== input.initialInput.mode || initial.source !== input.initialInput.source) {
          throw new SessionInputConflictError("Agent Session ID already belongs to a different initial input");
        }
        return { session: existing, input: initial, queue: this.inputs.queue(existing.id), events: [], duplicate: true };
      }
      if (this.sessionCreationClaimExists(input.sessionId)) {
        throw new SessionAccessError(input.sessionId);
      }
      const seen = new Set<SessionId>();
      let ancestor: SessionRow | undefined = parent;
      let childDepth = 0;
      while (ancestor) {
        if (seen.has(ancestor.id)) throw new SessionInputConflictError("Agent ancestry contains a cycle");
        seen.add(ancestor.id);
        childDepth++;
        if (!ancestor.agent) break;
        ancestor = this.readSession(ancestor.agent.parentSessionId);
        if (!ancestor) throw new SessionInputConflictError("Agent parent Session is missing");
      }
      if (input.maxDepth !== undefined && childDepth > input.maxDepth) {
        throw new SessionInputConflictError(`Agent depth ${childDepth} exceeds maxDepth ${input.maxDepth}`);
      }
      const count = this.db.query<{ count: number }, [string]>("select count(*) as count from sessions where parent_session_id = ?").get(parent.id)!.count;
      if (input.maxChildren !== undefined && count >= input.maxChildren) {
        throw new SessionInputConflictError(`Agent ${parent.id} already has ${count} direct children (maxChildren: ${input.maxChildren}); resume an existing agent instead`);
      }
      const event: Extract<RuntimeEvent, { type: "session.created" }> = {
        id: crypto.randomUUID(), type: "session.created", sessionId: input.sessionId, time: Date.now() as TimestampMs,
        payload: { sessionId: input.sessionId, cwd: input.cwd, agent, ...(input.identity ? { identity: input.identity } : {}) },
      };
      const created = this.writeTransactionEvents([event]);
      const accepted = this.inputs.mutate({ ...input.initialInput, kind: "accept", sessionId: input.sessionId }, { sessionAccess: "child" });
      return { session: this.readSession(input.sessionId)!, input: accepted.input!, queue: accepted.queue, events: [...created, ...accepted.events] };
    });
    const result = this.runWithWriteRetry(() => transact.immediate());
    await this.writeMirrors(result.events);
    return result;
  }

  private readSession(sessionId: SessionId): SessionRow | undefined {
    const row = this.db.query<{
      id: string; cwd: string; title: string | null; status: "active" | "archived";
      created_at: number; updated_at: number; parent_session_id: string | null;
      agent_name: string | null; agent_path: string | null; agent_policy_json: string | null;
    }, [string]>("select * from sessions where id = ?").get(sessionId);
    if (!row) return undefined;
    return {
      id: row.id as SessionId, cwd: row.cwd, ...(row.title ? { title: row.title } : {}), status: row.status,
      createdAt: row.created_at, updatedAt: row.updated_at,
      ...(row.parent_session_id ? { agent: parseSessionAgentMetadata({
        parentSessionId: row.parent_session_id, name: row.agent_name, path: row.agent_path,
        policy: row.agent_policy_json ? decodeJson(row.agent_policy_json, undefined) : undefined,
      }) } : {}),
    };
  }

  async session(sessionId: SessionId): Promise<SessionRow | undefined> { return this.readSession(sessionId); }

  async childSessions(parentSessionId: SessionId): Promise<SessionRow[]> {
    return this.db.query<{ id: string }, [string]>("select id from sessions where parent_session_id = ? order by created_at, id").all(parentSessionId)
      .map((row) => this.readSession(row.id as SessionId)!);
  }

  async forkSession(input: StoreForkSessionInput): Promise<{ session: SessionRow; events: RuntimeEvent[] }> {
    const { sessionId: sourceId, newSessionId: sessionId } = input;
    const fork = this.db.transaction(() => {
      this.assertRegisteredHost();
      const source = this.sessionSummaries(sourceId)[0];
      if (!source || source.status !== "active") throw new SessionStateConflictError(sourceId, source?.status);
      if (source.agent) throw new SessionAccessError(sourceId);
      this.assertForkIdle(sourceId);
      if (this.sessionWasDeleted(sessionId)) throw new SessionStateConflictError(sessionId);
      const existing = this.readSession(sessionId);
      if (existing) throw new SessionAlreadyExistsError(sessionId, existing.cwd, source.cwd);
      if (this.sessionCreationClaimExists(sessionId)) throw new SessionCreationClaimConflictError(sessionId);

      try {
        return this.copyForkHistory(input, source);
      } catch (error) {
        // Blob files precede their SQLite references. Discard an aborted copy
        // while this transaction still reserves its previously absent namespace.
        try { this.content.deleteSessions([sessionId]); } catch { /* Preserve the copy error. */ }
        throw error;
      }
    });
    const { session, events, mirrorEvents } = this.runWithWriteRetry(() => fork.immediate());
    if (mirrorEvents) await this.writeMirrors(mirrorEvents);
    return { session, events };
  }

  private copyForkHistory(input: StoreForkSessionInput, source: SessionRow) {
    const { sessionId: sourceId, newSessionId: sessionId } = input;
    const time = Date.now() as TimestampMs;
    const ids = new ForkIdentities(sessionId);
    const events: RuntimeEvent[] = [];
    const mirrorEvents: RuntimeEvent[] | undefined = this.options.mirror ? [] : undefined;
    const write = (event: RuntimeEvent, historical = false): void => {
      // The target is new and the writer lock covers admission, history and receipts.
      // Ordinary append would acquire Host ownership of the fork before it is opened.
      this.applyProjection(event, this.insertEvent(event));
      // Historical tools/turns were executed in the source. Live observers see
      // the fork lifecycle; SSE readers catch up from the committed SQLite log.
      if (!historical) events.push(event);
      mirrorEvents?.push(event);
    };
    const latest = <T extends SessionEvent["type"]>(type: T) => {
      const row = this.db.query<StoredEventRow, [string, string]>(
        "select * from events where session_id = ? and type = ? order by seq desc limit 1",
      ).get(sourceId, type);
      return row ? this.eventFromRow(row).payload as Extract<SessionEvent, { type: T }>["payload"] : undefined;
    };
    const envelope = () => ({ id: crypto.randomUUID(), sessionId, time });
    const identity = latest("session.created")?.identity;
    write({ ...envelope(), type: "session.created", payload: { sessionId, cwd: source.cwd, ...(input.renderer ? { renderer: input.renderer } : {}), ...(identity ? { identity } : {}) } });

    const permission = latest("session.permission_mode_changed");
    if (permission) {
      // Grants, session loopback and pending approvals stay with the source conversation.
      const { allowSessionLoopback: _loopback, ...snapshot } = permission.snapshot;
      write({ ...envelope(), type: "session.permission_mode_changed", payload: {
        sessionId, sessionOnly: true, source: "fork", mode: permission.mode,
        snapshot, expectedRevision: 0, revision: 1,
      } });
    }

    const history = this.db.prepare<StoredEventRow, string[]>(`select * from events where session_id = ?
      and type in (${FORK_HISTORY_TYPES.map(() => "?").join(",")}) order by seq`);
    try {
      for (const row of history.iterate(sourceId, ...FORK_HISTORY_TYPES)) {
        write(ids.historyEvent(this.eventFromRow(row) as ForkHistoryEvent), true);
      }
    } finally {
      history.finalize();
    }
    // Older materialized messages can have parent links outside message.created.
    const parents = this.db.query<{ id: string; parent_id: string }, [string]>(
      "select id, parent_id from messages where session_id = ? and parent_id is not null",
    ).all(sourceId);
    for (const row of parents) {
      this.db.query("update messages set parent_id = ? where session_id = ? and id = ?")
        .run(ids.remap("msg", row.parent_id), sessionId, ids.remap("msg", row.id));
    }
    this.inputs.forkSettled(sourceId, ids);

    const modelSelection = latest("session.model_changed")?.modelSelection ?? input.defaults?.modelSelection;
    const reasoningLevel = latest("session.reasoning_changed")?.reasoningLevel ?? input.defaults?.reasoningLevel;
    const serviceTier = latest("session.service_tier_changed")?.serviceTier ?? input.defaults?.serviceTier;
    const policy = latest("session.delegation_changed")?.policy ?? input.defaults?.delegationPolicy;
    if (modelSelection) write({ ...envelope(), type: "session.model_changed", payload: { sessionId, modelSelection, sessionOnly: true } });
    if (reasoningLevel) write({ ...envelope(), type: "session.reasoning_changed", payload: { sessionId, reasoningLevel, sessionOnly: true } });
    if (serviceTier) write({ ...envelope(), type: "session.service_tier_changed", payload: { sessionId, serviceTier, sessionOnly: true } });
    if (policy) write({ ...envelope(), type: "session.delegation_changed", payload: { sessionId, policy } });

    const suffix = " · 分支";
    const base = (source.title?.trim() || source.preview?.trim() || "新会话").replace(/\s+/gu, " ");
    const title = input.title === undefined
      ? base.slice(0, SESSION_TITLE_MAX_CHARS - suffix.length).replace(/[\uD800-\uDBFF]$/u, "").trimEnd() + suffix
      : normalizeSessionTitle(input.title);
    write({ ...envelope(), type: "session.renamed", payload: { sessionId, title } });
    write({ ...envelope(), type: "session.status_changed", payload: { sessionId, status: "idle", reason: "session_forked" } });
    write({ ...envelope(), type: "session.forked", payload: { sessionId, sourceSessionId: sourceId } });
    return { session: this.sessionSummaries(sessionId)[0]!, events, mirrorEvents };
  }

  private assertForkIdle(sessionId: SessionId): void {
    const busy = this.db.query(`with latest_status as (
        select seq, json_extract(payload_json, '$.status') as status from events
        where session_id = $id and type = 'session.status_changed' order by seq desc limit 1
      ), latest_turn as (
        select seq, json_extract(payload_json, '$.turnId') as id from events
        where session_id = $id and type = 'turn.started' order by seq desc limit 1
      )
      select 1 where
        exists (select 1 from session_run_claims where session_id = $id and lease_expires_at > $now)
        or exists (select 1 from session_creation_claims where session_id = $id and lease_expires_at > $now)
        or exists (select 1 from session_inputs where session_id = $id and state in ('pending', 'claimed'))
        or exists (select 1 from approvals where session_id = $id and status = 'pending')
        or exists (select 1 from latest_status where status in ('running', 'waiting_for_approval', 'cancelling'))
        or exists (
          select 1 from latest_turn t where not exists (
            select 1 from events e where e.session_id = $id and e.type = 'turn.completed'
            and e.seq > t.seq and json_extract(e.payload_json, '$.turnId') = t.id
          ) and not exists (select 1 from latest_status where seq > t.seq and status in ('idle', 'failed', 'cancelled'))
        )`).get({ id: sessionId, now: Date.now() });
    if (busy) throw new SessionRunClaimConflictError(sessionId);
  }

  async deleteSession(sessionId: SessionId, options: { sessionAccess?: "root" | "child" } = {}): Promise<SessionId[]> {
    const remove = this.db.transaction(() => {
      const target = this.readSession(sessionId);
      if (!target) throw new SessionStateConflictError(sessionId);
      if (!!target.agent !== (options.sessionAccess === "child")) throw new SessionAccessError(sessionId);
      this.acquireSessionOwnershipInTransaction(sessionId);
      const ids = this.db.query<{ id: string }, [string]>(`with recursive tree(id) as (
        select ? union select session.id from sessions session join tree on session.parent_session_id = tree.id
      ) select id from tree`).all(sessionId).map((row) => row.id as SessionId);
      const sessions = ids.map((id) => this.readSession(id)!);
      const now = Date.now();
      for (const id of ids) {
        const liveRun = this.db.query<{ found: number }, [string, number]>(
          "select 1 as found from session_run_claims where session_id = ? and lease_expires_at > ?",
        ).get(id, now);
        if (liveRun) throw new SessionRunClaimConflictError(id);
        const liveCreation = this.db.query<{ found: number }, [string, number]>(
          "select 1 as found from session_creation_claims where session_id = ? and lease_expires_at > ?",
        ).get(id, now);
        if (liveCreation) throw new SessionCreationClaimConflictError(id);
      }
      for (const table of ["events", "message_parts", "messages", "tool_calls", "approvals", "session_inputs",
        "session_dispatch", "session_input_revocations", "session_creation_claims", "session_run_claims"] as const) {
        const statement = this.db.query(`delete from ${table} where session_id = ?`);
        for (const id of ids) statement.run(id);
      }
      for (const id of ids) this.db.query("delete from denial_corrections where root_session_id = ? or actor_session_id = ?").run(id, id);
      for (const id of ids) this.db.query("delete from session_host_owners where root_session_id = ?").run(id);
      for (const id of ids) this.db.query("insert or ignore into deleted_sessions(session_id) values (?)").run(id);
      for (const id of ids) this.db.query("delete from sessions where id = ?").run(id);
      // Keep connection-owned claim identities: late writes must fail their
      // durable fence after its row is deleted, including expired operations.
      return sessions;
    });
    const sessions = this.runWithWriteRetry(() => remove.immediate());
    const ids = sessions.map((session) => session.id);
    try {
      // Content is written only inside SQLite write transactions. Recheck
      // absence under that same lock so a recreated ID never loses new blobs.
      this.runWithWriteRetry(() => this.db.transaction(() => {
        this.content.deleteSessions(ids.filter((id) => !this.readSession(id)));
      }).immediate());
    } catch (error) { this.reportDeleteCleanupError(error, sessions); }
    if (this.options.mirror) {
      await this.queueMirrorOperation(async () => {
        try { await this.options.mirror?.deleteSessions?.(sessions); }
        catch (error) { this.reportDeleteCleanupError(error, sessions); }
      });
    }
    return ids;
  }

  private reportDeleteCleanupError(error: unknown, sessions: readonly SessionRow[]): void {
    try { this.options.onSessionDeleteCleanupError?.(error, sessions); }
    catch { /* Diagnostics cannot change an already committed deletion. */ }
  }

  async flushInputMirrors(): Promise<void> { await this.mirrorOperations; }

  async append(event: RuntimeEvent, options?: EventAppendOptions): Promise<void> {
    await this.appendCommitted(event, options);
  }

  async appendCommitted(event: RuntimeEvent, options?: EventAppendOptions): Promise<boolean> {
    const durableEvents = isTransientEvent(event) ? [] : [event];
    const committed = this.writeTransaction(
      durableEvents,
      options?.runClaim,
      options?.creationClaim,
      [event],
    );
    if (durableEvents.length === 0) return true;
    if (committed.length === 0) return false;
    await this.writeMirrors(committed);
    return true;
  }

  async appendMany(
    events: readonly RuntimeEvent[],
    options?: EventAppendOptions,
  ): Promise<void> {
    await this.appendManyCommitted(events, options);
  }

  async appendManyCommitted(
    events: readonly RuntimeEvent[],
    options?: EventAppendOptions,
  ): Promise<readonly RuntimeEvent[]> {
    const durableEvents = events.filter((event) => !isTransientEvent(event));
    const committed = this.writeTransaction(
      durableEvents,
      options?.runClaim,
      options?.creationClaim,
      events,
    );
    await this.writeMirrors(committed);
    const committedIds = new Set(committed.map((event) => event.id));
    const accepted = events.filter((event) => isTransientEvent(event) || committedIds.has(event.id));
    return accepted;
  }

  claimSessionCreation(input: {
    sessionId: SessionId;
    claimId: string;
    cwd: string;
    time: number;
    leaseDurationMs: number;
  }): { status: "claimed" | "already_exists" } {
    const claim = this.db.transaction(() => {
      // A store connection is the implicit fence for ordinary session-scoped
      // appends. Never replace its claim in place: doing so would let the stale
      // caller's writes pass under the replacement claim stored in this map.
      if (this.ownedCreationClaims.has(input.sessionId) || this.sessionWasDeleted(input.sessionId)) {
        return { status: "already_exists" as const };
      }
      const existing = this.db
        .query<{ found: number }, [string]>(`select 1 as found from sessions where id = ? limit 1`)
        .get(input.sessionId);
      if (existing) return { status: "already_exists" as const };
      this.acquireSessionOwnershipInTransaction(input.sessionId, true);
      this.db.query(
        `delete from session_creation_claims where session_id = ? and lease_expires_at <= ?`,
      ).run(input.sessionId, input.time);
      const existingClaim = this.db
        .query<{ found: number }, [string]>(
          `select 1 as found from session_creation_claims where session_id = ? limit 1`,
        )
        .get(input.sessionId);
      if (existingClaim) return { status: "already_exists" as const };
      this.db.query(
        `insert into session_creation_claims
           (session_id, claim_id, cwd, claimed_at, heartbeat_at, lease_expires_at)
         values (?, ?, ?, ?, ?, ?)`,
      ).run(
        input.sessionId,
        input.claimId,
        input.cwd,
        input.time,
        input.time,
        input.time + input.leaseDurationMs,
      );
      return { status: "claimed" as const };
    });
    const result = this.runWithWriteRetry(() => claim());
    if (result.status === "claimed") this.ownedCreationClaims.set(input.sessionId, input.claimId);
    return result;
  }

  renewSessionCreation(input: {
    sessionId: SessionId;
    claimId: string;
    time: number;
    leaseDurationMs: number;
  }): boolean {
    if (this.ownedCreationClaims.get(input.sessionId) !== input.claimId) return false;
    const renewed = this.runWithWriteRetry(() => this.db.transaction(() => {
      if (this.sessionWasDeleted(input.sessionId)) return { changes: 0 };
      this.acquireSessionOwnershipInTransaction(input.sessionId, true);
      return this.db.query(
      `update session_creation_claims
          set heartbeat_at = ?, lease_expires_at = ?
        where session_id = ? and claim_id = ? and lease_expires_at > ?`,
    ).run(
      input.time,
      input.time + input.leaseDurationMs,
      input.sessionId,
      input.claimId,
      input.time,
    );
    }).immediate());
    return renewed.changes === 1;
  }

  releaseSessionCreation(input: { sessionId: SessionId; claimId: string }): void {
    if (this.ownedCreationClaims.get(input.sessionId) !== input.claimId) return;
    this.runWithWriteRetry(() => {
      this.db.query(
        `delete from session_creation_claims where session_id = ? and claim_id = ?`,
      ).run(input.sessionId, input.claimId);
    });
    if (this.ownedCreationClaims.get(input.sessionId) === input.claimId) {
      this.ownedCreationClaims.delete(input.sessionId);
    }
  }

  sessionRunClaim(sessionId: SessionId): { claimId: string; leaseExpiresAt: number } | undefined {
    const row = this.db.query<{ claim_id: string; lease_expires_at: number }, [string]>(
      "select claim_id, lease_expires_at from session_run_claims where session_id = ?",
    ).get(sessionId);
    return row ? { claimId: row.claim_id, leaseExpiresAt: row.lease_expires_at } : undefined;
  }

  claimSessionRun(input: {
    sessionId: SessionId;
    claimId: string;
    sessionAccess?: "root" | "child";
    time: number;
    leaseDurationMs: number;
  }): { status: "claimed" | "busy" | "inactive" | "not_found" | "forbidden"; sessionStatus?: string } {
    const claim = this.db.transaction(() => {
      const session = this.db
        .query<{ status: string; parent_session_id: string | null }, [string]>(`select status, parent_session_id from sessions where id = ?`)
        .get(input.sessionId);
      if (!session) return { status: "not_found" as const };
      if (session.status !== "active") {
        return { status: "inactive" as const, sessionStatus: session.status };
      }
      if (!!session.parent_session_id !== (input.sessionAccess === "child")) return { status: "forbidden" as const };
      this.acquireSessionOwnershipInTransaction(input.sessionId);
      // See claimSessionCreation: replacing an owned claim on this connection
      // would erase the identity needed to reject the old operation's appends.
      if (this.ownedRunClaims.has(input.sessionId)) return { status: "busy" as const };
      this.db.query(
        `delete from session_creation_claims where session_id = ? and lease_expires_at <= ?`,
      ).run(input.sessionId, input.time);
      const creationClaim = this.db
        .query<{ found: number }, [string]>(
          `select 1 as found from session_creation_claims where session_id = ? limit 1`,
        )
        .get(input.sessionId);
      if (creationClaim) return { status: "busy" as const };
      const inserted = this.db.query(
        `insert into session_run_claims
           (session_id, claim_id, claimed_at, heartbeat_at, lease_expires_at)
         values (?, ?, ?, ?, ?)
         on conflict(session_id) do update set
           claim_id = excluded.claim_id,
           claimed_at = excluded.claimed_at,
           heartbeat_at = excluded.heartbeat_at,
           lease_expires_at = excluded.lease_expires_at
         where session_run_claims.lease_expires_at <= ?`,
      ).run(
        input.sessionId,
        input.claimId,
        input.time,
        input.time,
        input.time + input.leaseDurationMs,
        input.time,
      );
      return inserted.changes === 1
        ? { status: "claimed" as const }
        : { status: "busy" as const };
    });
    const result = this.runWithWriteRetry(() => claim());
    if (result.status === "claimed") this.ownedRunClaims.set(input.sessionId, input.claimId);
    return result;
  }

  isSessionRunCurrent(claim: SessionRunClaimFence): boolean {
    const durable = this.sessionRunClaim(claim.sessionId);
    return this.ownedRunClaims.get(claim.sessionId) === claim.claimId && durable?.claimId === claim.claimId
      && durable.leaseExpiresAt > Date.now() && this.canRecoverSession(claim.sessionId);
  }

  renewSessionRun(input: {
    sessionId: SessionId;
    claimId: string;
    time: number;
    leaseDurationMs: number;
  }): boolean {
    if (this.ownedRunClaims.get(input.sessionId) !== input.claimId) return false;
    const renewed = this.runWithWriteRetry(() => this.db.transaction(() => {
      this.acquireSessionOwnershipInTransaction(input.sessionId, false);
      return this.db.query(
      `update session_run_claims
          set heartbeat_at = ?, lease_expires_at = ?
        where session_id = ? and claim_id = ? and lease_expires_at > ?`,
    ).run(
      input.time,
      input.time + input.leaseDurationMs,
      input.sessionId,
      input.claimId,
      input.time,
    );
    }).immediate());
    return renewed.changes === 1;
  }

  releaseSessionRun(input: { sessionId: SessionId; claimId: string }): void {
    if (this.ownedRunClaims.get(input.sessionId) !== input.claimId) return;
    this.runWithWriteRetry(() => {
      this.db.query(
        `delete from session_run_claims where session_id = ? and claim_id = ?`,
      ).run(input.sessionId, input.claimId);
    });
    if (this.ownedRunClaims.get(input.sessionId) === input.claimId) {
      this.ownedRunClaims.delete(input.sessionId);
    }
  }

  private eventQueryConditions(query: EventQuery): { where: string; params: Record<string, unknown> } {
    if (query.afterEventId && query.beforeEventId) {
      throw new TypeError("Event queries cannot combine afterEventId and beforeEventId");
    }
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};

    if (query.sessionId) {
      clauses.push("session_id = $sessionId");
      params.sessionId = query.sessionId;
    }
    if (query.type) {
      clauses.push("type = $type");
      params.type = query.type;
    }
    if (query.afterEventId) {
      const cursorClauses = ["id = $afterEventId"];
      const cursorParams: Record<string, unknown> = { afterEventId: query.afterEventId };
      if (query.sessionId) {
        cursorClauses.push("session_id = $sessionId");
        cursorParams.sessionId = query.sessionId;
      }
      const cursor = this.db
        .query<{ found: number }, any>(
          `select 1 as found from events where ${cursorClauses.join(" and ")} limit 1`,
        )
        .get(cursorParams);
      if (!cursor) throw new UnknownEventCursorError(query.afterEventId);
      clauses.push("seq > (select seq from events where id = $afterEventId)");
      params.afterEventId = query.afterEventId;
    }
    if (query.beforeEventId) {
      const cursorClauses = ["id = $beforeEventId"];
      const cursorParams: Record<string, unknown> = { beforeEventId: query.beforeEventId };
      if (query.sessionId) {
        cursorClauses.push("session_id = $sessionId");
        cursorParams.sessionId = query.sessionId;
      }
      const cursor = this.db
        .query<{ found: number }, any>(
          `select 1 as found from events where ${cursorClauses.join(" and ")} limit 1`,
        )
        .get(cursorParams);
      if (!cursor) throw new UnknownEventCursorError(query.beforeEventId);
      clauses.push("seq < (select seq from events where id = $beforeEventId)");
      params.beforeEventId = query.beforeEventId;
    }

    return { where: clauses.length ? `where ${clauses.join(" and ")}` : "", params };
  }

  async eventReplayBoundary(query: EventReplayBoundaryQuery = {}): Promise<EventReplayBoundary> {
    const { where, params } = this.eventQueryConditions(query);
    const limit = query.limit ?? 5_000;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("Replay limit must be a positive safe integer");
    const tail = query.tail && !query.afterEventId;
    // Fetch only small identity rows. The extra tail identity anchors the
    // selected window without ever materializing its (possibly huge) bodies.
    const rows = this.db.query<{ id: string }, any>(
      `select id from events ${where} order by seq ${tail ? "desc" : "asc"} limit $limit`,
    ).all({ ...params, limit: tail ? limit + 1 : limit });
    const afterEventId = tail ? rows[limit]?.id : query.afterEventId;
    return { ...(afterEventId ? { afterEventId } : {}), count: Math.min(limit, rows.length) };
  }

  async runtimeSnapshot(query: { sessionId?: SessionId; maxBytes?: number; controlsOnly?: boolean } = {}) {
    return readRuntimeStateSnapshot(this.db, query, this.content);
  }

  /** Reserve a durable range for the owner of this root; restarts cannot reuse a call sequence. */
  reserveReviewCallRange(root: SessionId, size: number): number {
    this.assertSessionOwnership(root);
    return this.db.query<{ high_water: number }, [string, number]>(`
      insert into review_call_sequences values (?, ?) on conflict(root_id) do update
      set high_water = high_water + excluded.high_water returning high_water`).get(root, size)!.high_water;
  }

  /** Session-wide grants can be resolved in a sibling's session. Keep an ABA-safe root watermark. */
  rootApprovalSequence(root: SessionId): number {
    return this.db.query<{ seq: number }, [string]>(`
      with recursive tree(id) as (select ? union all select s.id from sessions s join tree on s.parent_session_id = tree.id)
      select coalesce(max((select max(seq) from events where session_id = tree.id and type = 'approval.resolved')), 0) as seq from tree`
    ).get(root)!.seq;
  }

  toolCallStatus(sessionId: SessionId, callId: ToolCallId): ToolCallStatus | undefined {
    const row = this.db.query<{ status: ToolCallStatus | "rejected" }, [string, string]>(
      "select status from tool_calls where session_id = ? and id = ?").get(sessionId, callId);
    return row?.status === "rejected" ? "failed" : row?.status;
  }

  /** Read one ordered prefix across the selected sessions, resolving only bounded event bodies. */
  *sequencedEvents(sessions: readonly SessionId[], types: readonly RuntimeEvent["type"][], after: number, maxBytes: number) {
    const statement = this.db.prepare<StoredEventRow, [number, string, string, number]>(`
      select seq, id, type, time, session_id, content_version,
             case when length(cast(payload_json as blob)) <= ? then payload_json end as payload_json
        from events where session_id in (select value from json_each(?))
      and type in (select value from json_each(?)) and seq > ? order by seq`);
    try {
      for (const row of statement.iterate(maxBytes, JSON.stringify(sessions), JSON.stringify(types), after)) {
        if (row.payload_json === null ||
          (row.content_version === 1 && this.content.resolvedJsonBytes(JSON.parse(row.payload_json)) > maxBytes)) {
          throw new EventPageTooLargeError(row.id, maxBytes + 1, maxBytes);
        }
        yield { seq: row.seq, event: this.eventFromRow(row) as RuntimeEvent };
      }
    } finally { statement.finalize(); }
  }

  async events(query: EventQuery = {}): Promise<EventEnvelope[]> {
    const { where, params } = this.eventQueryConditions(query);
    const limit = query.limit ?? 500;
    params.limit = limit;

    const compactPayload = query.compactRequests
      ? `case when type = 'model.request_prepared' then
           json_remove(json_set(payload_json, '$.contentVersion',
             coalesce(json_extract(payload_json, '$.contentVersion'), json_extract(payload_json, '$.request.contentVersion'), json_extract(payload_json, '$.request.$chiliContent.contentVersion'))), '$.request')
         when type = 'session.tool_order_changed' then json_remove(payload_json, '$.declaration')
         when type in ('message.part_added', 'message.part_committed') and json_extract(payload_json, '$.part.type') = 'tool_result'
           then json_remove(payload_json, '$.part.structuredData')
         else payload_json end`
      : "payload_json";
    const payload = query.maxBytes !== undefined && query.compactRequests
      ? `case when length(cast(payload_json as blob)) > ${MAX_BOUNDED_COMPACTION_SOURCE_BYTES}
           then payload_json else ${compactPayload} end`
      : compactPayload;

    if (query.maxBytes !== undefined) {
      if (!Number.isSafeInteger(query.maxBytes) || query.maxBytes < 1) {
        throw new TypeError("Event page maxBytes must be a positive safe integer");
      }
      const tail = !!query.tail && !query.afterEventId;
      const candidates = this.db.prepare<Omit<StoredEventRow, "payload_json"> & { payload_bytes: number }, any>(
        `select seq, id, type, time, session_id, content_version, coalesce(${query.compactRequests ? "compact_payload_bytes" : "payload_bytes"}, length(cast(${payload} as blob))) as payload_bytes
         from events ${where} order by seq ${tail ? "desc" : "asc"} limit $limit`,
      );
      const result: EventEnvelope[] = [];
      let bytes = 0;
      try {
        for (const row of candidates.iterate(params)) {
          const envelope = {
            id: row.id, type: row.type, time: row.time, payload: {},
            ...(row.session_id ? { sessionId: row.session_id } : {}),
          };
          const estimatedBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8") - 2 + row.payload_bytes;
          if (bytes + estimatedBytes > query.maxBytes) {
            if (result.length === 0) throw new EventPageTooLargeError(row.id, estimatedBytes, query.maxBytes);
            break;
          }
          // Only a proven bounded payload crosses from SQLite into JS. Oversized
          // multi-megabyte rows cannot force an unbounded JSON decode first.
          const body = this.db.query<{ payload_json: string }, [number]>(
            `select ${payload} as payload_json from events where seq = ?`,
          ).get(row.seq)!;
          const storedPayload = decodeJson<Record<string, unknown>>(body.payload_json, {});
          const resolvedBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8") - 2 + (row.content_version === 1 ? this.content.resolvedJsonBytes(storedPayload) : Buffer.byteLength(body.payload_json));
          if (bytes + resolvedBytes > query.maxBytes) {
            if (result.length === 0) throw new EventPageTooLargeError(row.id, resolvedBytes, query.maxBytes);
            break;
          }
          const event = this.eventFromRow({ ...row, payload_json: body.payload_json });
          const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8");
          if (bytes + eventBytes > query.maxBytes) {
            if (result.length === 0) throw new EventPageTooLargeError(row.id, eventBytes, query.maxBytes);
            break;
          }
          result.push(event);
          bytes += eventBytes;
        }
      } finally {
        // Bun's SQLite iterator does not reset its statement on early break
        // or throw. Release the read lock before a later write/checkpoint.
        candidates.finalize();
      }
      return tail ? result.reverse() : result;
    }

    const orderAndLimit = query.tail && !query.afterEventId
      ? `from (
           select seq, id, type, time, session_id, payload_json, content_version
           from events
           ${where}
           order by seq desc
           limit $limit
         )
         order by seq asc`
      : `from events
         ${where}
         order by seq asc
         limit $limit`;

    const rows = this.db
      .query<StoredEventRow, any>(
        `select seq, id, type, time, session_id, content_version, ${payload} as payload_json
         ${orderAndLimit}`,
      )
      .all(params);

    return rows.map((row) => this.eventFromRow(row));
  }

  async sessions(): Promise<SessionRow[]> {
    return this.sessionSummaries();
  }

  private sessionSummaries(sessionId?: SessionId): SessionRow[] {
    return this.db
      .query<{
        id: string;
        cwd: string;
        title: string | null;
        preview: string | null;
        status: "active" | "archived";
        created_at: number;
        updated_at: number;
        parent_session_id: string | null;
        agent_name: string | null;
        agent_path: string | null;
        agent_policy_json: string | null;
      }, string[]>(
        `select s.id, s.cwd, s.title, s.status, s.created_at, s.updated_at,
                s.parent_session_id, s.agent_name, s.agent_path, s.agent_policy_json,
                (select json_object('encoded', mp.content_version,
                          'display', json_extract(mp.data_json, '$.displayText'),
                          'text', json_extract(mp.data_json, '$.text'))
                 from messages m
                 join message_parts mp on mp.message_id = m.id
                 where m.session_id = s.id
                   and m.role = 'user'
                   and mp.type = 'text'
                 order by m.created_event_seq desc, m.created_at desc, m.id desc, mp.ordinal asc
                 limit 1) as preview
         from sessions s
         ${sessionId === undefined ? "" : "where s.id = ?"}
         order by s.updated_at desc, s.id desc`,
      )
      .all(...(sessionId === undefined ? [] : [sessionId]))
      .map((row) => ({
        id: row.id as SessionRow["id"],
        cwd: row.cwd,
        ...(row.title ? { title: row.title } : {}),
        ...(row.preview ? { preview: this.sessionPreview(row.preview) } : {}),
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...(row.parent_session_id ? { agent: parseSessionAgentMetadata({
          parentSessionId: row.parent_session_id, name: row.agent_name, path: row.agent_path,
          policy: decodeJson(row.agent_policy_json, undefined),
        }) } : {}),
      }));
  }

  async messages(sessionId: Message["sessionId"]): Promise<Message[]> {
    const messages = this.db
      .query<MessageRow, [string]>(
        `select id, session_id, turn_id, role, parent_id, created_at
         from messages
         where session_id = ?
         order by created_event_seq asc, created_at asc, id asc`,
      )
      .all(sessionId);
    const pendingDeltas = this.pendingMessagePartDeltas(sessionId);

    return messages.map((message) => {
      const parts = this.db
        .query<PartRow, [string]>(
          `select data_json, delta_event_seq, content_version
           from message_parts
           where message_id = ?
           order by ordinal asc`,
        )
        .all(message.id)
        .map((row) => {
          let part = decodeJson<MessagePart>(row.data_json, {} as MessagePart);
          if (row.content_version === 1) part = this.content.resolve(part);
          for (const delta of pendingDeltas.get(part.id) ?? []) {
            if (delta.seq <= row.delta_event_seq) continue;
            part = applyPartDelta(part, delta.field, delta.delta);
          }
          return part;
        });

      const result: Message = {
        id: message.id as Message["id"],
        sessionId: message.session_id as Message["sessionId"],
        role: message.role,
        parts,
        createdAt: message.created_at as Message["createdAt"],
      };
      if (message.parent_id) {
        result.parentId = message.parent_id as MessageId;
      }
      if (message.turn_id) {
        result.turnId = message.turn_id as TurnId;
      }
      return result;
    });
  }

  async sessionStats({ sessionId }: { sessionId: string }) { return this.usage.read(sessionId); }
  async conversationOutline(query: { sessionId: string }) { return new ConversationHistoryReader(this.db, this.content).outline(query.sessionId); }
  async conversationPage(query: ConversationQuery) { return new ConversationHistoryReader(this.db, this.content).page(query); }
  async historyMessage(query: HistoryMessageQuery) { return new ConversationHistoryReader(this.db, this.content).messagePage(query); }
  async historyContent(query: HistoryContentQuery) { return new ConversationHistoryReader(this.db, this.content).read(query); }
  async historyTools(query: HistoryToolsQuery) { return new ConversationHistoryReader(this.db, this.content).tools(query); }

  async pendingApprovals(sessionId?: ApprovalRow["sessionId"], limit?: number): Promise<ApprovalRow[]> {
    const boundedLimit = limit === undefined ? undefined : Math.max(1, Math.min(10_000, Math.trunc(limit)));
    const limitSql = boundedLimit === undefined ? "" : " limit ?";
    // A root conversation decides the approvals of every agent it delegated to.
    const sql = sessionId
      ? `select * from approvals where status = 'pending' and (session_id = ? or root_session_id = ?) order by created_at asc${limitSql}`
      : `select * from approvals where status = 'pending' order by created_at asc${limitSql}`;
    const params = [sessionId, sessionId, boundedLimit].filter((value) => value !== undefined);
    const rows = this.db.query<Record<string, unknown>, any>(sql).all(...params);

    return rows.map((row) => approvalFromRow(row));
  }

  /** A random key shared by every Host on this store, created once (e.g. correction fingerprints). */
  hostSecret(name: string): Uint8Array {
    this.runWithWriteRetry(() => this.db.query("insert or ignore into host_secrets(name, value) values (?, ?)")
      .run(name, crypto.getRandomValues(new Uint8Array(32))));
    const row = this.db.query<{ value: Uint8Array }, [string]>("select value from host_secrets where name = ?").get(name);
    if (!row) throw new Error(`Host secret ${name} is missing`);
    return new Uint8Array(row.value);
  }

  /** Records a complete-model denial the user may correct (design §6.2). Idempotent per call. */
  recordModelDenial(input: { rootSessionId: SessionId; deniedCallId: ToolCallId; actorSessionId: SessionId; toolName: string;
    summary: string; fingerprint: string; time: number }): void {
    this.runWithWriteRetry(() => this.db.query(`insert or ignore into denial_corrections
      (root_session_id, denied_call_id, actor_session_id, tool_name, summary, fingerprint, status, created_at)
      values (?, ?, ?, ?, ?, ?, 'denied', ?)`).run(input.rootSessionId, input.deniedCallId, input.actorSessionId,
      input.toolName, input.summary.slice(0, 4_000), input.fingerprint, input.time));
  }

  denialCorrection(rootSessionId: SessionId, deniedCallId: ToolCallId): DenialCorrectionRow | undefined {
    const row = this.db.query<Record<string, unknown>, [string, string]>(
      "select * from denial_corrections where root_session_id = ? and denied_call_id = ?").get(rootSessionId, deniedCallId);
    return row ? denialCorrectionFromRow(row) : undefined;
  }

  /** Model denials of a root conversation not corrected yet, oldest first. */
  correctableDenials(rootSessionId: SessionId): DenialCorrectionRow[] {
    return this.db.query<Record<string, unknown>, [string]>(
      "select * from denial_corrections where root_session_id = ? and status in ('denied', 'expired') order by created_at, rowid")
      .all(rootSessionId).map(denialCorrectionFromRow);
  }

  /**
   * The user approves one denied action once: in one transaction the denial
   * gets its one-time approval and `approval.correction_recorded` is written.
   * A retried click with the same key, or a second denial of the same still
   * unused action, replays instead of approving twice.
   */
  beginDenialCorrection(input: { rootSessionId: SessionId; deniedCallId: ToolCallId; approvalId: ApprovalId;
    idempotencyKey?: string; time: number }): BeginDenialCorrectionResult {
    const begin = this.db.transaction((): BeginDenialCorrectionResult => {
      const raw = this.db.query<Record<string, unknown>, [string, string]>(
        "select * from denial_corrections where root_session_id = ? and denied_call_id = ?").get(input.rootSessionId, input.deniedCallId);
      if (!raw) return { status: "not_found", events: [] };
      const current = denialCorrectionFromRow(raw);
      if (current.status === "pending") return { status: "replayed", row: current, events: [] };
      if (current.status === "consumed") {
        // A retried click (same key) gets its original outcome even after the approval was used.
        return input.idempotencyKey !== undefined && raw.idempotency_key === input.idempotencyKey
          ? { status: "replayed", row: current, events: [] } : { status: "used", events: [] };
      }
      const sharing = this.db.query<Record<string, unknown>, [string, string]>(
        "select * from denial_corrections where root_session_id = ? and fingerprint = ? and status = 'pending' limit 1").get(input.rootSessionId, String(raw.fingerprint));
      if (sharing) return { status: "replayed", row: denialCorrectionFromRow(sharing), events: [] };
      this.db.query(`update denial_corrections set status = 'pending', approval_id = ?, idempotency_key = ?, corrected_at = ?,
          note_session_id = null, note_input_id = null
        where root_session_id = ? and denied_call_id = ? and status in ('denied', 'expired')`).run(input.approvalId, input.idempotencyKey ?? null,
        input.time, input.rootSessionId, input.deniedCallId);
      const events = this.writeTransactionEvents([{ id: crypto.randomUUID(), type: "approval.correction_recorded", sessionId: input.rootSessionId,
        time: input.time as TimestampMs, payload: { approvalId: input.approvalId, rootSessionId: input.rootSessionId,
          actorSessionId: current.actorSessionId, deniedCallId: input.deniedCallId, toolName: current.toolName } }]);
      return { status: "corrected", row: this.denialCorrection(input.rootSessionId, input.deniedCallId)!, events };
    });
    return this.runWithWriteRetry(() => begin.immediate());
  }

  /** Binds a pending correction to the trusted note input that delivers it to the actor. */
  attachCorrectionNote(input: { rootSessionId: SessionId; approvalId: ApprovalId; noteSessionId: SessionId; noteInputId: string }): void {
    this.runWithWriteRetry(() => this.db.query(`update denial_corrections set note_session_id = ?, note_input_id = ?
      where root_session_id = ? and approval_id = ? and status = 'pending'`).run(input.noteSessionId, input.noteInputId, input.rootSessionId, input.approvalId));
  }

  /** Undoes an unused correction whose note could not be delivered. */
  withdrawDenialCorrection(input: { rootSessionId: SessionId; approvalId: ApprovalId; time: number }): RuntimeEvent[] {
    const withdraw = this.db.transaction((): RuntimeEvent[] => {
      const row = this.db.query<{ denied_call_id: string }, [string, string]>(`update denial_corrections
        set status = 'denied', approval_id = null, idempotency_key = null, corrected_at = null, note_session_id = null, note_input_id = null
        where root_session_id = ? and approval_id = ? and status = 'pending' returning denied_call_id`).get(input.rootSessionId, input.approvalId);
      if (!row) return [];
      return this.writeTransactionEvents([{ id: crypto.randomUUID(), type: "approval.correction_closed", sessionId: input.rootSessionId,
        time: input.time as TimestampMs, payload: { approvalId: input.approvalId, deniedCallId: row.denied_call_id as ToolCallId, reason: "withdrawn" } }]);
    });
    return this.runWithWriteRetry(() => withdraw.immediate());
  }

  /**
   * Atomically consumes the unused correction of this exact action and actor:
   * exactly one caller across every Host on this store wins. It is bound to the
   * evidence after the correction (design §6.2): only a call made while the
   * actor executes its note input may use it, and new human input (in the
   * actor's or the root conversation) or the end of that execution voids it.
   */
  consumeDenialCorrection(input: { rootSessionId: SessionId; actorSessionId: SessionId; fingerprint: string; callId: ToolCallId;
    time: number }): { status: "consumed" | "expired"; row: DenialCorrectionRow; events: RuntimeEvent[] } | undefined {
    const consume = this.db.transaction(() => {
      const raw = this.db.query<Record<string, unknown>, [string, string, string]>(`select * from denial_corrections
        where root_session_id = ? and fingerprint = ? and actor_session_id = ? and status = 'pending' order by corrected_at, rowid limit 1`)
        .get(input.rootSessionId, input.fingerprint, input.actorSessionId);
      if (!raw || !raw.note_input_id) return undefined;
      const note = this.db.query<{ accepted_at: number; state: string }, [string, string]>(
        "select accepted_at, state from session_inputs where input_id = ? and session_id = ?").get(String(raw.note_input_id), input.actorSessionId);
      const humanAfter = note ? this.db.query<{ found: number }, [string, string, number]>(`select 1 as found from session_inputs
        where session_id in (?, ?) and accepted_at > ? and source not like 'agent%' and source not like 'notice:%'
          and source <> 'approval:correction' limit 1`).get(input.rootSessionId, input.actorSessionId, note.accepted_at) : null;
      const close = (reason: "consumed" | "expired") => {
        const row = this.db.query<Record<string, unknown>, [string, string | null, number, string, string]>(`update denial_corrections
          set status = ?, consumed_by_call_id = ?, consumed_at = ? where root_session_id = ? and denied_call_id = ? and status = 'pending'
          returning *`).get(reason, reason === "consumed" ? input.callId : null, input.time, input.rootSessionId, String(raw.denied_call_id));
        if (!row) return undefined;
        const closed = denialCorrectionFromRow(row);
        const events = this.writeTransactionEvents([{ id: crypto.randomUUID(), type: "approval.correction_closed", sessionId: input.rootSessionId,
          time: input.time as TimestampMs, payload: { approvalId: closed.approvalId!, deniedCallId: closed.deniedCallId, reason,
            ...(reason === "consumed" ? { callId: input.callId } : {}) } }]);
        return { status: reason, row: closed, events };
      };
      if (!note || humanAfter || note.state === "settled") return close("expired");
      // Still queued: the actor has not seen the note yet, so this call is not its answer.
      if (note.state !== "claimed") return undefined;
      return close("consumed");
    });
    return this.runWithWriteRetry(() => consume.immediate());
  }

  async approval(approvalId: string): Promise<ApprovalRow | undefined> {
    const row = this.db.query<Record<string, unknown>, [string]>("select * from approvals where id = ?").get(approvalId);
    return row ? approvalFromRow(row) : undefined;
  }

  private writeTransaction(
    events: readonly RuntimeEvent[],
    runClaim?: SessionRunClaimFence,
    creationClaim?: SessionCreationClaimFence,
    fenceEvents: readonly RuntimeEvent[] = events,
  ): RuntimeEvent[] {
    const run = this.db.transaction((items: readonly RuntimeEvent[]) => {
      return this.writeTransactionEvents(items, runClaim, creationClaim, fenceEvents);
    });
    return this.runWithWriteRetry(() => run.immediate(events));
  }

  private writeTransactionEvents(
    events: readonly RuntimeEvent[],
    runClaim?: SessionRunClaimFence,
    creationClaim?: SessionCreationClaimFence,
    fenceEvents: readonly RuntimeEvent[] = events,
  ): RuntimeEvent[] {
    this.assertRunClaimFence(runClaim, fenceEvents);
    this.assertCreationClaimFence(creationClaim, fenceEvents);
    for (const event of fenceEvents) {
      if (event.sessionId) {
        // The initial snapshot can share a creation transaction with a root row
        // that is not visible until projection below.
        const initializing = event.type === "session.permission_mode_changed" && event.payload.source === "default";
        this.acquireSessionOwnershipInTransaction(event.sessionId, event.type === "session.created" || initializing,
          event.type === "session.created" ? event.payload.agent?.parentSessionId : undefined);
      }
      validateScopedEventSessionIdentity(event);
      this.assertOwnedCreationClaim(event.sessionId);
      this.assertOwnedRunClaim(event.sessionId);
      if (event.sessionId && this.sessionWasDeleted(event.sessionId)) throw new SessionStateConflictError(event.sessionId);
    }
    const committed: RuntimeEvent[] = [];
    for (const event of events) {
      if (event.type === "session.permission_mode_changed") {
        const root = this.readSession(event.sessionId);
        if (!root || root.agent || (root.status !== "active" && event.payload.source !== "migrated-default")) throw new SessionAccessError(event.sessionId);
        if (event.payload.idempotencyKey && this.permissionEvent(event.sessionId, event.payload.idempotencyKey)) {
          throw new SessionInputConflictError("Permission idempotency key already used");
        }
        const current = this.permissionEvent(event.sessionId);
        if ((current?.revision ?? 0) !== event.payload.expectedRevision || event.payload.revision !== event.payload.expectedRevision + 1) {
          throw new SessionInputConflictError("Session permission revision changed");
        }
      }
      const eventSeq = this.insertEvent(event);
      this.applyProjection(event, eventSeq);
      committed.push(event);
    }
    return committed;
  }

  permissionEvent(sessionId: SessionId, key?: string): Extract<RuntimeEvent, { type: "session.permission_mode_changed" }>["payload"] | undefined {
    const query = "select * from events where type = 'session.permission_mode_changed' and session_id = ?";
    const row = key === undefined
      ? this.db.query<StoredEventRow, [string]>(query + " order by seq desc limit 1").get(sessionId)
      : this.db.query<StoredEventRow, [string, string]>(query + " and json_extract(payload_json, '$.idempotencyKey') = ? limit 1").get(sessionId, key);
    if (row) return (this.eventFromRow(row) as Extract<RuntimeEvent, { type: "session.permission_mode_changed" }>).payload;
    return undefined;
  }

  private sessionWasDeleted(sessionId: SessionId): boolean {
    return this.db.query<{ found: number }, [string]>("select 1 as found from deleted_sessions where session_id = ?").get(sessionId) !== null;
  }

  private assertCreationClaimFence(
    creationClaim: SessionCreationClaimFence | undefined,
    events: readonly RuntimeEvent[],
  ): void {
    if (!creationClaim) return;
    if (events.some((event) => event.sessionId !== creationClaim.sessionId)) {
      throw new SessionCreationClaimConflictError(creationClaim.sessionId);
    }
    const durableClaim = this.db
      .query<{ claim_id: string; lease_expires_at: number }, [string]>(
        `select claim_id, lease_expires_at from session_creation_claims where session_id = ?`,
      )
      .get(creationClaim.sessionId);
    if (
      this.ownedCreationClaims.get(creationClaim.sessionId) !== creationClaim.claimId
      || !durableClaim
      || durableClaim.claim_id !== creationClaim.claimId
      || durableClaim.lease_expires_at <= Date.now()
    ) {
      throw new SessionCreationClaimConflictError(creationClaim.sessionId);
    }
  }

  private assertRunClaimFence(
    runClaim: SessionRunClaimFence | undefined,
    events: readonly RuntimeEvent[],
  ): void {
    if (!runClaim) return;
    const durableClaim = this.db
      .query<{ claim_id: string; lease_expires_at: number }, [string]>(
        `select claim_id, lease_expires_at from session_run_claims where session_id = ?`,
      )
      .get(runClaim.sessionId);
    if (
      this.ownedRunClaims.get(runClaim.sessionId) !== runClaim.claimId
      || !durableClaim
      || durableClaim.claim_id !== runClaim.claimId
      || durableClaim.lease_expires_at <= Date.now()
    ) {
      throw new SessionRunClaimConflictError(runClaim.sessionId);
    }
    for (const event of events) {
      if (event.sessionId !== runClaim.sessionId) {
        throw new SessionRunClaimConflictError(runClaim.sessionId);
      }
    }
  }

  private assertOwnedCreationClaim(sessionId: SessionId | undefined): void {
    if (!sessionId) return;
    const ownedClaimId = this.ownedCreationClaims.get(sessionId);
    if (!ownedClaimId) return;
    const durableClaim = this.db
      .query<{ claim_id: string; lease_expires_at: number }, [string]>(
        `select claim_id, lease_expires_at from session_creation_claims where session_id = ?`,
      )
      .get(sessionId);
    if (
      !durableClaim
      || durableClaim.claim_id !== ownedClaimId
      || durableClaim.lease_expires_at <= Date.now()
    ) {
      throw new SessionCreationClaimConflictError(sessionId);
    }
  }

  private assertOwnedRunClaim(sessionId: SessionId | undefined): void {
    if (!sessionId) return;
    const ownedClaimId = this.ownedRunClaims.get(sessionId);
    if (!ownedClaimId) return;
    const durableClaim = this.db
      .query<{ claim_id: string; lease_expires_at: number }, [string]>(
        `select claim_id, lease_expires_at from session_run_claims where session_id = ?`,
      )
      .get(sessionId);
    if (
      !durableClaim
      || durableClaim.claim_id !== ownedClaimId
      || durableClaim.lease_expires_at <= Date.now()
    ) {
      throw new SessionRunClaimConflictError(sessionId);
    }
  }

  needsApprovalPresence(rootSessionId: SessionId): boolean {
    return Boolean(this.db.query(`with recursive tree(id) as (
      select $root union select s.id from sessions s join tree on s.parent_session_id = tree.id
    ) select 1 where exists (select 1 from approvals where root_session_id = $root and status = 'pending')
      or exists (select 1 from session_run_claims where session_id in tree and lease_expires_at > $now)
      or exists (select 1 from session_inputs i left join session_dispatch d on d.session_id = i.session_id
        where i.session_id in tree and i.state in ('pending', 'claimed')
          and (i.state = 'claimed' or coalesce(d.paused, 0) = 0))`).get({ root: rootSessionId, now: Date.now() }));
  }

  /** Stay on the active cadence for runnable input, expiring leases and pending approvals. */
  hasRecoveryWork(): boolean {
    return Boolean(this.recoveryCursor?.ownedWork || this.db.query(`select 1 where
      exists (select 1 from session_creation_claims where lease_expires_at > $now)
      or exists (select 1 from session_run_claims where lease_expires_at > $now)
      or exists (select 1 from session_inputs i left join session_dispatch d on d.session_id = i.session_id
        where i.state in ('pending', 'claimed') and (i.state = 'claimed' or coalesce(d.paused, 0) = 0))
      or exists (select 1 from approvals where status = 'pending')`).get({ now: Date.now() }));
  }

  inputRecoveryCandidates(includePending: boolean): { root: SessionId[]; child: SessionId[] } {
    const rows = this.db.query<{ id: SessionId; parent_session_id: string | null }, []>(
      `select s.id, s.parent_session_id from sessions s where s.status = 'active' and s.id in (
         select i.session_id from session_inputs i where i.state in ('pending', 'claimed')
         ${includePending ? "" : "and i.state = 'claimed'"}
       )`,
    ).all();
    const result: { root: SessionId[]; child: SessionId[] } = { root: [], child: [] };
    for (const row of rows) result[row.parent_session_id ? "child" : "root"].push(row.id);
    return result;
  }

  async reconcileStaleTurns(input: StaleTurnRecoveryInput): Promise<RuntimeEvent[]> {
    const status = input.status ?? "failed";
    const reason = input.reason ?? "stale_turn_recovered";
    const now = (input.now ?? Date.now()) as TimestampMs;
    const reconcile = this.db.transaction(() => {
      // Capture the high-water mark in the same SQLite snapshot as the candidates.
      const seq = this.db.query<{ seq: number }, []>("select coalesce(max(seq), 0) as seq from events").get()!.seq;
      const previous = input.incremental ? this.recoveryCursor : undefined;
      const unfinished: SessionId[] = [];
      let ownedWork = false;
      const rows = previous?.seq === seq && !previous.unfinished.length ? [] : this.db
        .query<{
          session_id: string;
          turn_seq: number | null;
          turn_time: number | null;
          turn_id: string | null;
          status_seq: number | null;
          status_time: number | null;
          runtime_status: string | null;
          completion_time: number | null;
        }, Record<string, string | number>>(
          `select session.id as session_id,
                  turn.seq as turn_seq, turn.time as turn_time,
                  json_extract(turn.payload_json, '$.turnId') as turn_id,
                  runtime.seq as status_seq, runtime.time as status_time,
                  json_extract(runtime.payload_json, '$.status') as runtime_status,
                  (
                    select max(completed.time)
                      from events completed
                     where completed.session_id = session.id
                       and completed.type = 'turn.completed'
                       and json_extract(completed.payload_json, '$.turnId') = json_extract(turn.payload_json, '$.turnId')
                  ) as completion_time
             from sessions session
             left join events turn on turn.seq = (
               select seq from events where session_id = session.id and type = 'turn.started' order by seq desc limit 1
             )
             left join events runtime on runtime.seq = (
               select seq from events where session_id = session.id and type = 'session.status_changed' order by seq desc limit 1
             )
            where session.status = 'active'
              ${previous ? `and session.id in (
                select value from json_each($unfinished)
                union select session_id from events where seq > $after
                  and type in ('turn.started', 'turn.completed', 'session.status_changed', 'session.created')
              )` : ""}
            order by coalesce(turn.seq, runtime.seq) asc`,
        )
        .all(previous ? { after: previous.seq, unfinished: JSON.stringify(previous.unfinished) } : {});

      const events: RuntimeEvent[] = [];
      for (const row of rows) {
        const sessionId = row.session_id as SessionId;
        const transientStatus = row.runtime_status === "running"
          || row.runtime_status === "waiting_for_approval"
          || row.runtime_status === "cancelling";
        const statusAfterTurn = row.status_seq !== null && row.turn_seq !== null && row.status_seq > row.turn_seq;
        if (!transientStatus && (row.turn_id === null || row.completion_time !== null || statusAfterTurn)) continue;
        // Keep candidates even while another Host holds a lease or the age threshold
        // has not elapsed. Neither expiry requires a new durable event.
        unfinished.push(sessionId);
        if (!this.canRecoverSession(sessionId)) continue;
        ownedWork = true;
        if (this.ownedCreationClaims.has(sessionId) || this.ownedRunClaims.has(sessionId) || this.db.query(`select 1 where
            exists (select 1 from session_creation_claims where session_id = $id and lease_expires_at > $now)
            or exists (select 1 from session_run_claims where session_id = $id and lease_expires_at > $now)`)
            .get({ id: sessionId, now })) continue;
        const base = { time: now, sessionId };

        if (row.turn_id === null || row.turn_seq === null || row.turn_time === null) {
          // Runtime publishes the prompt-level running state before the runner
          // can append turn.started. A crash in that window still needs a
          // terminal recovery event, but there is no turn identity to attach.
          if (
            !transientStatus
            || row.status_time === null
            || row.status_time >= input.staleBefore
          ) continue;
          events.push({
            ...base,
            id: input.createId("event"),
            type: "session.status_changed",
            payload: { sessionId, status, reason },
          });
          continue;
        }

        const lastActivityAt = Math.max(
          row.turn_time,
          row.status_time ?? Number.NEGATIVE_INFINITY,
          row.completion_time ?? Number.NEGATIVE_INFINITY,
        );
        if (lastActivityAt >= input.staleBefore) continue;

        const turnId = row.turn_id as TurnId;

        if (row.completion_time === null) {
          events.push({
            ...base,
            id: input.createId("event"),
            type: "turn.completed",
            payload: { turnId, status },
          });
        }

        events.push({
          ...base,
          id: input.createId("event"),
          type: "session.status_changed",
          payload: {
            sessionId,
            status,
            turnId,
            reason,
          },
        });
      }

      // Approval waiters belonged to the interrupted process. Preserve their
      // audit history, but never present a stale request as a live decision or
      // carry it forward as authority for a future execution. This also closes
      // requests left behind by older recovery code in already terminal sessions.
      const approvals = this.db.query<{
        id: string;
        session_id: string | null;
        call_id: string | null;
        tool_status: string | null;
      }, { now: number; staleBefore: number }>(
        `select approval.id, approval.session_id, approval.call_id, tool.status as tool_status
           from approvals approval
           left join tool_calls tool
             on tool.id = approval.call_id and tool.session_id = approval.session_id
          where approval.status = 'pending'
            and approval.created_at < $staleBefore
            and not exists (
              select 1 from events event
               where event.session_id = approval.session_id and event.time >= $staleBefore
            )
            and not exists (
              select 1 from session_creation_claims creation
               where creation.session_id = approval.session_id and creation.lease_expires_at > $now
            )
            and not exists (
              select 1 from session_run_claims run
               where run.session_id = approval.session_id and run.lease_expires_at > $now
            )
          order by approval.created_at, approval.id`,
      ).all({ now: Number(now), staleBefore: input.staleBefore });
      const finishedCalls = new Set<string>();
      for (const approval of approvals) {
        const sessionId = approval.session_id as SessionId | null;
        if (sessionId && !this.canRecoverSession(sessionId)) continue;
        if (sessionId && (this.ownedCreationClaims.has(sessionId) || this.ownedRunClaims.has(sessionId))) continue;
        const base = { time: now, ...(sessionId ? { sessionId } : {}) };
        events.push({
          ...base,
          id: input.createId("event"),
          type: "approval.resolved",
          payload: {
            approvalId: approval.id as ApprovalId,
            decision: "deny",
            feedback: "Approval expired because its execution was interrupted. A new execution must be reviewed again.",
            closure: "interrupted",
          },
        });
        if (sessionId && approval.call_id && !finishedCalls.has(approval.call_id)
          && ["pending", "running", "waiting_for_approval"].includes(approval.tool_status ?? "")) {
          finishedCalls.add(approval.call_id);
          events.push({
            ...base,
            sessionId,
            id: input.createId("event"),
            type: "tool.call_finished",
            payload: {
              callId: approval.call_id as ToolCallId,
              status: "failed",
              synthetic: true,
              error: "Execution was interrupted while awaiting approval. Inspect current state before retrying.",
            },
          });
        }
      }

      if (events.length > 0) this.writeTransactionEvents(events);
      return { events, cursor: { seq, unfinished, ownedWork } };
    });
    const { events, cursor } = this.runWithWriteRetry(() => reconcile());
    this.recoveryCursor = cursor;
    if (events.length === 0) return [];
    await this.writeMirrors(events);
    return events;
  }

  private runWithWriteRetry<T>(action: () => T): T {
    const attempts = Math.max(1, Math.trunc(this.options.writeRetryAttempts ?? 6));
    let delayMs = 25;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return action();
      } catch (error) {
        if (attempt >= attempts || !isSqliteBusyError(error)) throw error;
        sleepSync(delayMs);
        delayMs = Math.min(delayMs * 2, 500);
      }
    }
    throw new Error("SQLite write retry exhausted");
  }

  private async writeMirror(event: RuntimeEvent): Promise<void> {
    if (!this.options.mirror) return;
    try {
      await this.options.mirror.write(event);
    } catch (error) {
      this.options.onMirrorError?.(error, event);
    }
  }

  private queueMirrorOperation(operation: () => Promise<void>): Promise<void> {
    const pending = this.mirrorOperations.catch(() => undefined).then(operation);
    this.mirrorOperations = pending;
    return pending;
  }

  private writeMirrors(events: readonly RuntimeEvent[]): Promise<void> {
    // Only actual exports need serialization. Queuing empty work delays event
    // publication in ordinary Hosts, which do not configure a mirror.
    if (!this.options.mirror || events.length === 0) return Promise.resolve();
    return this.queueMirrorOperation(async () => {
      for (const event of events) await this.writeMirror(event);
    });
  }

  private insertEvent(event: RuntimeEvent): number {
    const result = this.db
      .query(
        `insert into events (id, type, time, session_id, payload_json, payload_bytes, compact_payload_bytes, content_version)
         values (?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        event.id,
        event.type,
        event.time,
        event.sessionId ?? null,
        encodeJson(this.content.storePayload(event.type, event.payload, event.sessionId)),
        Buffer.byteLength(encodeJson(event.payload)),
        Buffer.byteLength(encodeJson(compactEventPayload(event))),
      );
    return Number(result.lastInsertRowid);
  }

  private sessionCreationClaimExists(sessionId: SessionId): boolean {
    this.db.query(
      `delete from session_creation_claims where session_id = ? and lease_expires_at <= ?`,
    ).run(sessionId, Date.now());
    return this.db
      .query<{ found: number }, [string]>(
        `select 1 as found from session_creation_claims where session_id = ? limit 1`,
      )
      .get(sessionId) !== null;
  }

  private sessionRunClaimExists(sessionId: SessionId): boolean {
    this.db.query(
      `delete from session_run_claims where session_id = ? and lease_expires_at <= ?`,
    ).run(sessionId, Date.now());
    return this.db
      .query<{ found: number }, [string]>(
        `select 1 as found from session_run_claims where session_id = ? limit 1`,
      )
      .get(sessionId) !== null;
  }

  private applyProjection(event: RuntimeEvent, eventSeq: number): void {
    if (event.type === "turn.completed") {
      this.compactTurnMessagePartDeltas(event.payload.turnId);
      return;
    }
    if (event.type.startsWith("session.")) {
      this.applySessionEvent(event as SessionEvent);
      return;
    }
    if (event.type.startsWith("message.")) {
      this.applyMessageEvent(event as MessageEvent, eventSeq);
      return;
    }
    if (event.type.startsWith("tool.")) {
      this.applyToolEvent(event as ToolEvent);
      return;
    }
    if (event.type.startsWith("approval.")) {
      this.applyApprovalEvent(event as ApprovalEvent);
      return;
    }
  }

  private applySessionEvent(event: SessionEvent): void {
    if (event.type === "session.created") {
      const creationClaim = this.db
        .query<{
          claim_id: string;
          cwd: string;
          lease_expires_at: number;
        }, [string]>(
          `select claim_id, cwd, lease_expires_at
             from session_creation_claims
            where session_id = ?`,
        )
        .get(event.sessionId);
      const ownedCreationClaimId = this.ownedCreationClaims.get(event.sessionId);
      if (
        (!creationClaim && ownedCreationClaimId !== undefined)
        || (
          creationClaim !== null
          && (
            creationClaim.lease_expires_at <= Date.now()
            || ownedCreationClaimId !== creationClaim.claim_id
          )
        )
      ) {
        throw new SessionCreationClaimConflictError(event.sessionId);
      }
      if (creationClaim?.cwd !== undefined && creationClaim.cwd !== event.payload.cwd) {
        throw new SessionCwdConflictError(event.sessionId, creationClaim.cwd, event.payload.cwd);
      }
      const title = event.payload.cwd.split("/").filter(Boolean).at(-1) ?? "Untitled";
      const agent = event.payload.agent === undefined ? undefined : parseSessionAgentMetadata(event.payload.agent);
      if (agent) {
        if (agent.parentSessionId === event.sessionId) throw new SessionInputConflictError("Agent cannot be its own parent");
        const parent = this.readSession(agent.parentSessionId);
        if (!parent || parent.status !== "active" || agent.path !== `${parent.agent?.path ?? ROOT_AGENT_PATH}/${agent.name}`) throw new SessionInputConflictError("Agent parent or path does not match");
      }
      const inserted = this.db
        .query(
          `insert into sessions (id, cwd, title, status, created_at, updated_at, parent_session_id, agent_name, agent_path, agent_policy_json)
           values (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
           on conflict(id) do nothing`,
        )
        .run(event.sessionId, event.payload.cwd, title, event.time, event.time,
          agent?.parentSessionId ?? null, agent?.name ?? null, agent?.path ?? null, agent ? encodeJson(agent.policy) : null);
      if (inserted.changes === 0) {
        const persisted = this.db
          .query<{ cwd: string }, [string]>(`select cwd from sessions where id = ?`)
          .get(event.sessionId);
        if (persisted && persisted.cwd !== event.payload.cwd) {
          throw new SessionCwdConflictError(event.sessionId, persisted.cwd, event.payload.cwd);
        }
        throw new SessionAlreadyExistsError(
          event.sessionId,
          persisted?.cwd ?? event.payload.cwd,
          event.payload.cwd,
        );
      }
      return;
    }

    if (event.type === "session.archived") {
      this.db.query("update session_inputs set state = 'settled', outcome = 'cancelled', revision = revision + 1, updated_at = ? where session_id = ? and state = 'pending'").run(event.time, event.sessionId);
      this.db.query("update session_dispatch set paused = 1, revision = revision + 1 where session_id = ?").run(event.sessionId);
      const session = this.db
        .query<{ status: string }, [string]>(`select status from sessions where id = ?`)
        .get(event.sessionId);
      if (!session) throw new SessionStateConflictError(event.sessionId);
      if (session.status !== "active") {
        throw new SessionStateConflictError(event.sessionId, session.status);
      }
      if (this.sessionCreationClaimExists(event.sessionId) || this.sessionRunClaimExists(event.sessionId)) {
        throw new SessionRunClaimConflictError(event.sessionId);
      }
      this.db
        .query(`update sessions set status = 'archived', updated_at = ? where id = ?`)
        .run(event.time, event.sessionId);
      return;
    }

    if (event.type === "session.renamed") {
      this.db
        .query(`update sessions set title = ?, updated_at = ? where id = ?`)
        .run(event.payload.title, event.time, event.sessionId);
    }
  }

  private applyMessageEvent(event: MessageEvent, eventSeq: number): void {
    if (event.type === "message.created") {
      if (!event.sessionId) {
        throw new Error("message.created requires event.sessionId");
      }
      this.db
        .query(
          `insert into messages (id, session_id, turn_id, role, parent_id, created_at, created_event_seq)
           values (?, ?, ?, ?, null, ?, ?)
           on conflict(id) do nothing`,
        )
        .run(event.payload.messageId, event.sessionId, event.payload.turnId ?? null, event.payload.role, event.time, eventSeq);
      return;
    }

    if (event.type === "message.part_added" || event.type === "message.part_committed") {
      const part = event.payload.part;
      const ordinal = part.ordinal ?? this.nextPartOrdinal(part.messageId);
      this.db
        .query(
          `insert into message_parts (id, message_id, session_id, type, ordinal, data_json, delta_event_seq, created_at, content_version)
           values (?, ?, ?, ?, ?, ?, ?, ?, 1)
           on conflict(id) do update set data_json = excluded.data_json, delta_event_seq = excluded.delta_event_seq, content_version = 1,
             ordinal = case when json_extract(excluded.data_json, '$.ordinal') is null then message_parts.ordinal else excluded.ordinal end`,
        )
        .run(part.id, part.messageId, part.sessionId, part.type, ordinal, encodeJson(this.content.storePart(part)), event.type === "message.part_committed" ? eventSeq : 0, event.time);
      return;
    }

    if (event.type === "message.part_delta") {
      return;
    }
  }

  private pendingMessagePartDeltas(
    sessionId: SessionId,
  ): Map<string, { seq: number; field: string; delta: string }[]> {
    const rows = this.db
      .query<PendingPartDeltaRow, [string]>(
        `select events.seq,
                json_extract(events.payload_json, '$.partId') as part_id,
                events.payload_json
           from events
           join message_parts on message_parts.id = json_extract(events.payload_json, '$.partId')
          where events.session_id = ?
            and events.type = 'message.part_delta'
            and events.seq > message_parts.delta_event_seq
          order by events.seq asc`,
      )
      .all(sessionId);
    const deltas = new Map<string, { seq: number; field: string; delta: string }[]>();
    for (const row of rows) {
      const payload = decodeJson<{ field?: unknown; delta?: unknown }>(row.payload_json, {});
      if (typeof payload.field !== "string" || typeof payload.delta !== "string") continue;
      const items = deltas.get(row.part_id) ?? [];
      items.push({ seq: row.seq, field: payload.field, delta: payload.delta });
      deltas.set(row.part_id, items);
    }
    return deltas;
  }

  private compactTurnMessagePartDeltas(turnId: TurnId): void {
    const rows = this.db
      .query<PendingPartDeltaRow & PartRow, [string]>(
        `select events.seq,
                message_parts.id as part_id,
                events.payload_json,
                message_parts.data_json,
                message_parts.content_version,
                message_parts.delta_event_seq
           from events
           join message_parts on message_parts.id = json_extract(events.payload_json, '$.partId')
           join messages on messages.id = message_parts.message_id
          where events.type = 'message.part_delta'
            and messages.turn_id = ?
            and events.seq > message_parts.delta_event_seq
          order by events.seq asc`,
      )
      .all(turnId);
    const compacted = new Map<string, { part: MessagePart; seq: number }>();
    for (const row of rows) {
      const payload = decodeJson<{ field?: unknown; delta?: unknown }>(row.payload_json, {});
      if (typeof payload.field !== "string" || typeof payload.delta !== "string") continue;
      const current = compacted.get(row.part_id) ?? {
        part: row.content_version === 1 ? this.content.resolve(decodeJson<MessagePart>(row.data_json, {} as MessagePart)) : decodeJson<MessagePart>(row.data_json, {} as MessagePart),
        seq: row.delta_event_seq,
      };
      current.part = applyPartDelta(current.part, payload.field, payload.delta);
      current.seq = row.seq;
      compacted.set(row.part_id, current);
    }
    const update = this.db.query(
      `update message_parts
          set data_json = ?, delta_event_seq = ?, content_version = 1
        where id = ?`,
    );
    for (const [partId, item] of compacted) {
      update.run(encodeJson(this.content.storePart(item.part)), item.seq, partId);
    }
  }

  private applyToolEvent(event: ToolEvent): void {
    // External/provider IDs are never keys for this projection. Also fence
    // repeated writes so a reused ID cannot alter another session or turn.
    const existing = this.db.query<{ session_id: string | null; turn_id: string | null }, [string]>(
      "select session_id, turn_id from tool_calls where id = ?",
    ).get(event.payload.callId);
    if (existing && (existing.session_id !== (event.sessionId ?? null)
      || (event.type === "tool.call_started" && existing.turn_id !== event.payload.turnId))) {
      throw new Error(`Tool call identity conflict: ${event.payload.callId}`);
    }
    if (event.type === "tool.call_started") {
      this.db
        .query(
          `insert into tool_calls
             (id, provider_call_id, parent_call_id, session_id, turn_id, tool_name, status, input_json, started_at, updated_at, input_content_version)
           values (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, 1)
           on conflict(id) do update set
             status = excluded.status,
             provider_call_id = coalesce(excluded.provider_call_id, tool_calls.provider_call_id),
             parent_call_id = coalesce(excluded.parent_call_id, tool_calls.parent_call_id),
             updated_at = excluded.updated_at`,
        )
        .run(
          event.payload.callId,
          event.payload.providerCallId ?? null,
          event.payload.parentCallId ?? null,
          event.sessionId ?? null,
          event.payload.turnId,
          event.payload.toolName,
          encodeJson({ __chiliStoredValue: 1, value: this.content.jsonReference(event.payload.input, event.sessionId) }),
          event.time,
          event.time,
        );
      this.db.query("update tool_calls set display_subject = ? where id = ?").run(toolDisplaySubject(event.payload.input), event.payload.callId);
      return;
    }

    if (event.type === "tool.call_updated") {
      if (event.payload.metadata?.reviewObservation === true) return;
      this.db
        .query(`update tool_calls set status = ?, provider_call_id = coalesce(?, provider_call_id), input_content_version = case when ? is null then input_content_version else 1 end, input_json = coalesce(?, input_json), updated_at = ? where id = ?`)
        .run(event.payload.status, event.payload.providerCallId ?? null,
          event.payload.input === undefined ? null : 1,
          event.payload.input === undefined ? null : encodeJson({ __chiliStoredValue: 1, value: this.content.jsonReference(event.payload.input, event.sessionId) }),
          event.time, event.payload.callId);
      if (event.payload.input !== undefined) this.db.query("update tool_calls set display_subject = ? where id = ?").run(toolDisplaySubject(event.payload.input), event.payload.callId);
      return;
    }

    if (event.type === "tool.call_finished") {
      const denial = event.payload.status === "failed" ? event.payload.reviewDenialReason : undefined;
      const displayError = denial ?? event.payload.error;
      const errorName = event.payload.errorDetails?.name;
      const denialKind = denial !== undefined
        ? "review"
        : event.payload.status === "failed" && (errorName === "SandboxLaunchRefusedError" || errorName === "WindowsSandboxBackendError")
          ? "sandbox"
          : null;
      const readOnly = event.payload.readOnly === true ? 1 : event.payload.readOnly === false ? 0 : null;
      this.db
        .query(
          `update tool_calls
           set status = ?, display_error = ?, review_denial_source = ?, read_only = ?, denial_kind = ?, output = ?, error = ?, synthetic = ?, updated_at = ?, output_content_version = 1
           where id = ?`,
        )
        .run(
          denial !== undefined ? "rejected" : event.payload.status,
          displayError ? toolErrorSummary(displayError) : null,
          denial !== undefined ? event.payload.reviewDenialSource ?? null : null,
          readOnly,
          denialKind,
          event.payload.output === undefined ? null : this.content.storeText(event.payload.output, event.sessionId),
          event.payload.error === undefined ? null : this.content.storeText(event.payload.error, event.sessionId),
          event.payload.synthetic ? 1 : 0,
          event.time,
          event.payload.callId,
        );
    }
  }

  private applyApprovalEvent(event: ApprovalEvent): void {
    if (event.type === "approval.requested") {
      const card = event.payload.card;
      this.db
        .query(
          `insert into approvals
             (id, session_id, call_id, permission, patterns_json, max_approval_scope, metadata_json, status, created_at,
              root_session_id, actor_session_id, revision, card_json)
           values (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
           on conflict(id) do update set
             status = 'pending',
             max_approval_scope = excluded.max_approval_scope,
             metadata_json = excluded.metadata_json,
             root_session_id = excluded.root_session_id,
             actor_session_id = excluded.actor_session_id,
             revision = excluded.revision,
             card_json = excluded.card_json`,
        )
        .run(
          event.payload.approvalId,
          event.sessionId ?? null,
          event.payload.callId ?? null,
          event.payload.permission,
          encodeJson(event.payload.patterns),
          event.payload.maxApprovalScope ?? null,
          event.payload.metadata ? encodeJson(event.payload.metadata) : null,
          event.time,
          card?.rootSessionId ?? null,
          card?.actorSessionId ?? null,
          event.payload.revision ?? 0,
          card ? encodeJson(card) : null,
        );
      return;
    }

    if (event.type === "approval.resolved") {
      // Compare-and-set inside the event transaction: a resolution that names a
      // revision commits only while that exact revision is still pending, so
      // double clicks, racing clients and replays cannot write two decisions.
      const revision = event.payload.revision;
      const changes = this.db
        .query(
          `update approvals
           set status = 'resolved', decision = ?, feedback = ?, resolved_at = ?,
               closure = ?, resolution_key = ?, revision = revision + 1
           where id = ? and status = 'pending' and (? is null or revision = ?)`,
        )
        .run(
          event.payload.decision,
          event.payload.feedback ?? null,
          event.time,
          event.payload.closure ?? null,
          event.payload.requestKey ?? null,
          event.payload.approvalId,
          revision ?? null,
          revision ?? null,
        ).changes;
      if (changes === 0 && revision !== undefined) {
        throw new ApprovalStateConflictError(event.payload.approvalId, revision);
      }
    }
  }

  private nextPartOrdinal(messageId: string): number {
    const row = this.db
      .query<{ count: number }, [string]>(`select count(*) as count from message_parts where message_id = ?`)
      .get(messageId);
    return row?.count ?? 0;
  }

  private sessionPreview(json: string): string {
    const preview = JSON.parse(json) as { encoded: number; display?: unknown; text?: unknown };
    if (preview.encoded !== 1) return String(preview.display || preview.text || "").slice(0, 2_000);
    const value = this.content.resolveBounded({ __chiliContentVersion: 1, displayText: preview.display, text: preview.text }, 2_000);
    return String(value.displayText || value.text || "");
  }

  private eventFromRow(row: StoredEventRow): EventEnvelope {
    if (row.type.startsWith("session.") && !row.session_id) {
      throw new Error(`Cannot replay ${row.type}: event has no SessionId.`);
    }
    const event: EventEnvelope = {
      id: row.id,
      type: row.type,
      time: row.time as EventEnvelope["time"],
      payload: row.content_version === 1 ? this.content.resolve(decodeJson<Record<string, unknown>>(row.payload_json, {})) : decodeJson<Record<string, unknown>>(row.payload_json, {}),
    };
    if (row.session_id) {
      event.sessionId = row.session_id as SessionId;
    }
    return event;
  }
}

function validateScopedEventSessionIdentity(event: RuntimeEvent): void {
  if (event.type.startsWith("session.")) {
    const envelopeSessionId = event.sessionId;
    const payloadSessionId = (event.payload as { sessionId?: unknown }).sessionId;
    if (!envelopeSessionId) {
      throw new Error(`${event.type} requires event.sessionId`);
    }
    if (payloadSessionId !== envelopeSessionId) {
      throw new Error(
        `${event.type} payload sessionId ${String(payloadSessionId)} does not match event.sessionId ${envelopeSessionId}`,
      );
    }
    return;
  }
}

function approvalFromRow(row: Record<string, unknown>): ApprovalRow {
  const approval: ApprovalRow = {
    id: String(row.id),
    permission: String(row.permission),
    patterns: decodeJson(String(row.patterns_json), [] as string[]),
    status: row.status as ApprovalRow["status"],
    createdAt: Number(row.created_at),
  };
  if (row.session_id) approval.sessionId = String(row.session_id) as SessionId;
  if (row.call_id) approval.callId = String(row.call_id);
  if (isApprovalScope(row.max_approval_scope)) approval.maxApprovalScope = row.max_approval_scope;
  if (row.metadata_json) approval.metadata = decodeJson<Record<string, unknown>>(String(row.metadata_json), {});
  if (row.decision) approval.decision = row.decision as NonNullable<ApprovalRow["decision"]>;
  if (row.feedback) approval.feedback = String(row.feedback);
  if (row.resolved_at) approval.resolvedAt = Number(row.resolved_at);
  if (typeof row.revision === "number" && row.revision > 0) approval.revision = row.revision;
  if (row.root_session_id) approval.rootSessionId = String(row.root_session_id) as SessionId;
  if (row.actor_session_id) approval.actorSessionId = String(row.actor_session_id) as SessionId;
  if (row.card_json) {
    const card = decodeJson<ApprovalRow["card"] | undefined>(String(row.card_json), undefined);
    if (card) approval.card = card;
  }
  if (row.closure) approval.closure = String(row.closure) as NonNullable<ApprovalRow["closure"]>;
  if (row.resolution_key) approval.resolutionKey = String(row.resolution_key);
  return approval;
}

function isApprovalScope(value: unknown): value is NonNullable<ApprovalRow["maxApprovalScope"]> {
  return value === "once" || value === "session" || value === "persistent";
}

function applyPartDelta(part: MessagePart, field: string, delta: string): MessagePart {
  if (field === "text" && (part.type === "text" || part.type === "reasoning")) {
    return { ...part, text: part.text + delta };
  }
  if (field === "output" && part.type === "tool_result") {
    return { ...part, output: part.output + delta };
  }
  return part;
}

function isSqliteBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return message.includes("database is locked") || message.includes("database busy") || message.includes("sqlite_busy");
}

function configureSqliteJournalMode(
  db: Database,
  requestedMode: SqliteJournalMode,
  sqliteVersion: string,
): string {
  let actualMode = "unknown";
  try {
    const row = db
      .query<Record<string, unknown>, []>(`pragma journal_mode = ${requestedMode.toUpperCase()}`)
      .get();
    actualMode = String(row ? Object.values(row)[0] : "unknown").toLowerCase();
  } catch (error) {
    throw new SqliteJournalModeError(sqliteVersion, requestedMode, actualMode, error);
  }
  // SQLite in-memory databases report MEMORY and cannot be shared across
  // processes, so they do not meet the WAL-reset bug's preconditions.
  if (actualMode !== requestedMode && actualMode !== "memory") {
    throw new SqliteJournalModeError(sqliteVersion, requestedMode, actualMode);
  }
  return actualMode;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function compactEventPayload(event: RuntimeEvent): unknown {
  if (event.type === "session.tool_order_changed") {
    const { declaration, ...payload } = event.payload;
    return payload;
  }
  if (event.type === "model.request_prepared") {
    const { request, ...payload } = event.payload;
    return { ...payload, contentVersion: payload.contentVersion ?? request?.contentVersion ?? null };
  }
  if ((event.type === "message.part_added" || event.type === "message.part_committed") && event.payload.part.type === "tool_result") {
    const { structuredData: _omitted, ...part } = event.payload.part;
    return { ...event.payload, part };
  }
  return event.payload;
}

/** Bounded display metadata is written while the input is already in memory. */
function toolDisplaySubject(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = input as Record<string, unknown>;
  for (const key of ["description", "title", "file_path", "path", "pattern", "command", "cmd", "name"]) {
    if (typeof value[key] === "string" && value[key].trim()) return value[key].trim().slice(0, 240).replace(/\s+/g, " ");
  }
  return null;
}

function denialCorrectionFromRow(row: Record<string, unknown>): DenialCorrectionRow {
  return {
    rootSessionId: row.root_session_id as SessionId,
    deniedCallId: row.denied_call_id as ToolCallId,
    actorSessionId: row.actor_session_id as SessionId,
    toolName: String(row.tool_name),
    summary: String(row.summary),
    status: row.status as DenialCorrectionRow["status"],
    ...(row.approval_id ? { approvalId: row.approval_id as ApprovalId } : {}),
    ...(row.consumed_by_call_id ? { consumedByCallId: row.consumed_by_call_id as ToolCallId } : {}),
    ...(row.note_session_id ? { noteSessionId: row.note_session_id as SessionId } : {}),
    ...(row.note_input_id ? { noteInputId: String(row.note_input_id) } : {}),
    createdAt: Number(row.created_at),
    ...(row.corrected_at != null ? { correctedAt: Number(row.corrected_at) } : {}),
    ...(row.consumed_at != null ? { consumedAt: Number(row.consumed_at) } : {}),
  };
}
