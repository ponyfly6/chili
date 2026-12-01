import type { Database } from "bun:sqlite";
import { agentNoticeSource, runtimeInputNotice, agentInputSender } from "@chili/protocol";
import type {
  ApprovalId, RuntimeEvent, MessageId, PartId, RuntimeInputMode, RuntimeInputOutcome,
  RuntimeInputQueue, RuntimeSessionInput, SessionId, TimestampMs, TurnId,
  MessageImageContent, PersistedToolPolicy, SessionRenderer,
} from "@chili/protocol";
import type { SessionRunClaimFence } from "./types.js";
import type { ForkIdentities } from "./session-fork.js";
import type { StoredContentCodec } from "./content-store.js";

export interface StoredSessionInput extends RuntimeSessionInput {
  payload: string;
  claimId?: string;
  source: string;
  identity: string;
  /** This input was explicitly resumed after an interrupted or unsuccessful execution. */
  resumed: boolean;
}

export interface SessionInputMutationOptions {
  /** Trusted runtime option, never accepted from the input payload. */
  sessionAccess?: "root" | "child";
}

/** Maximum number of consecutive automatic notice runs between ordinary inputs. */
export const MAX_CONSECUTIVE_NOTICE_RUNS = 3;

export type SessionInputAccept = { kind: "accept"; renderer?: SessionRenderer; sessionId: SessionId; submissionId: string; inputId: string; mode: RuntimeInputMode; payload: string; text: string; source: string; identity?: string };

export type SessionInputMutation =
  | SessionInputAccept
  | { kind: "claim"; sessionId: SessionId; claimId: string; executionRef: string; leaseDurationMs: number; explicitResume?: boolean }
  | { kind: "promote"; sessionId: SessionId; inputId: string; claimId: string; text: string; displayText?: string; images?: readonly MessageImageContent[] }
  | { kind: "join"; sessionId: SessionId; inputId: string; expectedRevision: number; claimId: string; executionRef: string; parentInputId: string; turnId: TurnId; text: string; displayText?: string; images?: readonly MessageImageContent[] }
  | { kind: "read"; sessionId: SessionId; claimId: string }
  | { kind: "settle"; sessionId: SessionId; inputId: string; claimId: string; outcome: RuntimeInputOutcome; error?: string; resultMessageId?: MessageId; finalResponse?: string; stoppedBy?: SessionId }
  | { kind: "pause"; sessionId: SessionId }
  | { kind: "resume"; sessionId: SessionId; expectedRevision?: number; inputId?: string; expectedInputRevision?: number }
  | { kind: "archive"; sessionId: SessionId; eventId: string; time: TimestampMs }
  | { kind: "recover"; claimedOnly?: boolean; sessionId: SessionId }
  | { kind: "cancel"; sessionId: SessionId; inputId: string; expectedRevision: number }
  | { kind: "withdraw-notice"; sessionId: SessionId; source: string }
  | { kind: "cancel-source"; sessionId: SessionId; source: string };

export interface SessionInputMutationResult {
  input?: StoredSessionInput;
  queue: RuntimeInputQueue;
  events: RuntimeEvent[];
  duplicate?: boolean;
  noticeRecipients?: Array<{ sessionId: SessionId; child: boolean }>;
}

export interface SessionInputStore {
  supportsSessionInputs?(): boolean;
  sessionInputQueue(sessionId: SessionId): RuntimeInputQueue;
  sessionInput(sessionId: SessionId, submissionId: string): StoredSessionInput | undefined;
  sessionInputById(sessionId: SessionId, inputId: string): StoredSessionInput | undefined;
  /** Trusted accepted-input provenance, including inputs that have already settled. */
  sessionInputForMessage?(sessionId: SessionId, messageId: MessageId): StoredSessionInput | undefined;
  mutateSessionInputs(input: SessionInputMutation, options?: SessionInputMutationOptions): SessionInputMutationResult;
}

export class SessionInputConflictError extends Error {
  override readonly name = "SessionInputConflictError";
}

interface SettledDelegation { input_id: string; source: string; outcome: RuntimeInputOutcome }

interface InputRow {
  sequence: number; input_id: string; submission_id: string; session_id: string;
  mode: RuntimeInputMode; state: RuntimeSessionInput["state"]; revision: number;
  payload: string; identity: string; content_version: number; text: string; source: string;
  accepted_at: number; updated_at: number; claim_id: string | null;
  execution_ref: string | null; message_id: string | null; turn_id: string | null;
  outcome: RuntimeInputOutcome | null; error: string | null;
  result_message_id: string | null; resumed: number;
  read_at: number | null; parent_input_id: string | null;
}

interface InputRepositoryOptions {
  content?: Pick<StoredContentCodec, "storeText" | "readText" | "textBytes">;
  commit(events: readonly RuntimeEvent[], fence?: SessionRunClaimFence): void;
  claim(input: { sessionId: SessionId; claimId: string; sessionAccess: "root" | "child"; time: number; leaseDurationMs: number }): { status: string };
  forgetClaim(sessionId: SessionId, claimId: string): void;
  assertSession(sessionId: SessionId, options: SessionInputMutationOptions): void;
  retry<T>(operation: () => T): T;
}

/** Persists input receipts and queue state. RuntimeService owns dispatch and execution. */
export class SessionInputRepository {
  constructor(private readonly db: Database, private readonly options: InputRepositoryOptions) {}

  get(sessionId: SessionId, submissionId: string): StoredSessionInput | undefined {
    const row = this.db.query<InputRow, [string, string]>(
      "select * from session_inputs where session_id = ? and submission_id = ?",
    ).get(sessionId, submissionId);
    return row ? storedInput(row, this.options.content) : undefined;
  }

  getById(sessionId: SessionId, inputId: string): StoredSessionInput | undefined {
    const row = this.db.query<InputRow, [string, string]>(
      "select * from session_inputs where session_id = ? and input_id = ?",
    ).get(sessionId, inputId);
    return row ? storedInput(row, this.options.content) : undefined;
  }

  forMessage(sessionId: SessionId, messageId: MessageId): StoredSessionInput | undefined {
    const row = this.db.query<InputRow, [string, string]>(
      "select * from session_inputs where session_id = ? and message_id = ?",
    ).get(sessionId, messageId);
    return row ? storedInput(row, this.options.content) : undefined;
  }

  /** Copy historical attribution and task grouping without creating dispatchable work. */
  forkSettled(source: SessionId, ids: ForkIdentities): void {
    const rows = this.db.prepare<InputRow, [string]>(`select i.* from session_inputs i
      join messages m on m.id = i.message_id and m.session_id = i.session_id
      where i.session_id = ? and i.state = 'settled' order by i.sequence`);
    const insert = this.db.query(`insert into session_inputs
      (session_id, input_id, submission_id, mode, state, revision, payload, identity, text, source,
       accepted_at, updated_at, message_id, turn_id, outcome, error, result_message_id, read_at, parent_input_id, content_version)
      values (?, ?, ?, ?, 'settled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    try {
      for (const row of rows.iterate(source)) {
        const original = storedInput(row, this.options.content);
        const payload = forkInputPayload(original.payload, ids);
        const identity = original.identity === original.payload ? payload : original.identity;
        insert.run(ids.sessionId, ids.remap("input", row.input_id), ids.remap("submission", row.submission_id),
          row.mode, row.revision, this.options.content?.storeText(payload, ids.sessionId) ?? payload,
          this.options.content?.storeText(identity, ids.sessionId) ?? identity, row.text, row.source,
          row.accepted_at, row.updated_at, ids.remap("msg", row.message_id!), row.turn_id && ids.remap("turn", row.turn_id),
          row.outcome, row.error, row.result_message_id && ids.remap("msg", row.result_message_id),
          row.read_at, row.parent_input_id && ids.remap("input", row.parent_input_id), this.options.content ? 1 : 0);
      }
    } finally {
      rows.finalize();
    }
  }

  queue(sessionId: SessionId): RuntimeInputQueue {
    return this.db.transaction(() => this.readQueue(sessionId))();
  }

  private readQueue(sessionId: SessionId): RuntimeInputQueue {
    const state = this.db.query<{ paused: number; revision: number }, [string]>(
      "select paused, revision from session_dispatch where session_id = ?",
    ).get(sessionId);
    const rows = this.db.query<InputRow, [string]>(
      "select * from session_inputs where session_id = ? and state != 'settled' order by resumed desc, case mode when 'steer' then 0 else 1 end, sequence",
    ).all(sessionId);
    // Steer can finish newer submissions before older queued work. Recovery
    // follows settlement revisions, not the admission sequence.
    const interrupted = this.db.query<InputRow, [string, string]>(
      "select * from session_inputs where session_id = ? and state = 'settled' and outcome != 'completed' and claim_id is not null and parent_input_id is null and settled_revision > coalesce((select max(settled_revision) from session_inputs where session_id = ? and outcome = 'completed' and parent_input_id is null), 0) order by settled_revision desc limit 1",
    ).get(sessionId, sessionId);
    const count = this.db.query<{ count: number }, [string, string]>(
      "select count(*) as count from session_inputs where session_id = ? and outcome = 'interrupted' and settled_revision > coalesce((select max(settled_revision) from session_inputs where session_id = ? and outcome = 'completed'), 0)",
    ).get(sessionId, sessionId)?.count ?? 0;
    const active = rows.find((row) => row.state === "claimed");
    return {
      sessionId, paused: state?.paused === 1, revision: state?.revision ?? 0,
      pendingCount: rows.filter((row) => row.state === "pending").length,
      interruptedCount: count,
      ...(active?.execution_ref ? { executionRef: active.execution_ref } : {}),
      items: [...rows, ...(interrupted ? [interrupted] : [])].map(publicInput),
    };
  }

  mutate(command: SessionInputMutation, options: SessionInputMutationOptions = {}): SessionInputMutationResult {
    const time = Date.now();
    let claimed = false;
    const transact = this.db.transaction((): SessionInputMutationResult => {
      const { sessionId } = command;
      this.options.assertSession(sessionId, options);
      let input: StoredSessionInput | undefined;
      let changed = false;
      let fence: SessionRunClaimFence | undefined;
      const events: RuntimeEvent[] = [];
      const noticeRecipients: NonNullable<SessionInputMutationResult["noticeRecipients"]> = [];
      const settledDelegations: SettledDelegation[] = [];
      if (command.kind === "accept") {
        const notice = command.source.startsWith("notice:");
        const existing = this.db.query<InputRow, [string, string]>(
          "select * from session_inputs where session_id = ? and submission_id = ?",
        ).get(sessionId, command.submissionId);
        if (existing) {
          const identity = existing.content_version === 1 ? this.options.content?.readText(existing.identity) ?? existing.identity : existing.identity;
          if ((!notice && identity !== (command.identity ?? command.payload)) || existing.mode !== command.mode || existing.source !== command.source) {
            throw new SessionInputConflictError("Submission ID already belongs to different input or delivery mode");
          }
          return { input: storedInput(existing, this.options.content), queue: this.queue(sessionId), events, duplicate: true };
        }
        const queue = this.queue(sessionId);
        const revoked = this.db.query<{ found: number }, [string, string]>("select 1 as found from session_input_revocations where session_id = ? and source = ?").get(sessionId, command.source);
        if (revoked) throw new SessionInputConflictError("Input authorization was revoked");
        const activeClaim = this.db.query<{ found: number }, [string, number]>(
          "select 1 as found from session_run_claims where session_id = ? and lease_expires_at > ?",
        ).get(sessionId, time);
        if (command.mode === "start" && (activeClaim || queue.items.some((item) => item.state === "pending" && !item.notice) || queue.items.some((item) => item.state === "claimed"))) {
          throw new SessionInputConflictError("Session is busy or paused; enqueue input or explicitly resume it");
        }
        // Already-authorized completions must still settle when user intake is
        // full. Keep capacity for the user's next input to release capped notices.
        if (!notice) this.assertPendingCapacity(command, queue);
        if (Buffer.byteLength(command.payload) > 16 * 1024 * 1024) throw new Error("Input exceeds 16 MiB");
        const payload = this.options.content?.storeText(command.payload, sessionId) ?? command.payload;
        const identity = command.identity === undefined || command.identity === command.payload
          ? payload
          : this.options.content?.storeText(command.identity, sessionId) ?? command.identity;
        this.db.query("insert or ignore into session_dispatch(session_id) values (?)").run(sessionId);
        // A newly sent conversational message deliberately continues paused work.
        // Duplicate delivery returned above must never undo a later Stop.
        if (!notice) this.db.query("update session_dispatch set notice_runs = 0 where session_id = ?").run(sessionId);
        if (!notice && command.mode === "followup" && queue.paused) {
          const interrupted = queue.items.find((item) => item.state === "settled" && !item.parentInputId);
          if (!activeClaim && interrupted) this.resumeInput(sessionId, interrupted.inputId, time);
          this.db.query("update session_dispatch set paused = 0 where session_id = ?").run(sessionId);
        }
        // A fresh start can pick up deferred notices at its first model boundary.
        if (command.mode === "start") this.db.query("update session_dispatch set paused = 0 where session_id = ?").run(sessionId);
        this.db.query(`insert into session_inputs(input_id, submission_id, session_id, mode, state, payload, identity, content_version, text, source, accepted_at, updated_at)
          values (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`).run(
          command.inputId, command.submissionId, sessionId, command.mode, payload,
          identity, this.options.content ? 1 : 0, command.text.slice(0, 2000), command.source, time, time,
        );
        if (command.renderer && options.sessionAccess !== "child") {
          const bound = this.db.query(`select 1 from events where session_id = ?
            and type in ('session.created', 'session.renderer_bound')
            and json_extract(payload_json, '$.renderer') is not null limit 1`).get(sessionId);
          if (!bound) events.push({ id: crypto.randomUUID(), type: "session.renderer_bound", sessionId,
            time: time as TimestampMs, payload: { sessionId, renderer: command.renderer } });
        }
        input = this.get(sessionId, command.submissionId);
        changed = true;
      } else if (command.kind === "claim") {
        if (this.queue(sessionId).paused) return { queue: this.queue(sessionId), events };
        const orphan = this.db.query<{ found: number }, [string, number]>(`select 1 as found from session_inputs i where i.session_id = ? and i.state = 'claimed'
          and not exists(select 1 from session_run_claims r where r.session_id = i.session_id and r.claim_id = i.claim_id and r.lease_expires_at > ?) limit 1`).get(sessionId, time);
        if (orphan) return this.mutate({ kind: "recover", sessionId }, options);
        // Finish the explicitly resumed execution before later queue/steer
        // inputs. Once it settles, ordinary steer/FIFO ordering applies again.
        const row = this.db.query<InputRow, [string, number, number]>(`select i.* from session_inputs i join session_dispatch d on d.session_id = i.session_id
          where i.session_id = ? and state = 'pending' and (source not glob 'notice:*' or d.notice_runs < ? or ? = 1)
          order by resumed desc, (source glob 'notice:*'), case mode when 'steer' then 0 else 1 end, sequence limit 1`).get(sessionId, MAX_CONSECUTIVE_NOTICE_RUNS, command.explicitResume ? 1 : 0);
        if (!row) return { queue: this.queue(sessionId), events };
        const result = this.options.claim({ sessionId, claimId: command.claimId, sessionAccess: options.sessionAccess ?? "root", time, leaseDurationMs: command.leaseDurationMs });
        if (result.status !== "claimed") return { queue: this.queue(sessionId), events };
        if (!command.explicitResume && row.source.startsWith("notice:")) this.db.query("update session_dispatch set notice_runs = notice_runs + 1 where session_id = ?").run(sessionId);
        claimed = true;
        fence = { sessionId, claimId: command.claimId };
        this.db.query(`update session_inputs set state = 'claimed', revision = revision + 1, updated_at = ?, claim_id = ?, execution_ref = ?, message_id = ?, turn_id = ? where input_id = ?`).run(
          time, command.claimId, command.executionRef, `msg_input_${row.input_id}`, row.turn_id ? `turn_input_${row.input_id}_${row.revision}` : `turn_input_${row.input_id}`, row.input_id,
        );
        input = this.get(sessionId, row.submission_id);
        changed = true;
      } else if (command.kind === "read") {
        fence = { sessionId, claimId: command.claimId };
        changed = this.db.query("update session_inputs set read_at = ?, updated_at = ?, revision = revision + 1 where session_id = ? and claim_id = ? and state = 'claimed' and read_at is null")
          .run(time, time, sessionId, command.claimId).changes > 0;
      } else if (command.kind === "promote" || command.kind === "join" || command.kind === "settle") {
        let row = this.db.query<InputRow, [string, string]>("select * from session_inputs where session_id = ? and input_id = ?").get(sessionId, command.inputId);
        if (command.kind === "join") {
          const parent = this.getById(sessionId, command.parentInputId);
          if (!row || row.state !== "pending" || row.mode !== "followup" || row.revision !== command.expectedRevision
            || !parent || parent.state !== "claimed" || parent.claimId !== command.claimId || parent.executionRef !== command.executionRef
            || this.queue(sessionId).paused) throw new SessionInputConflictError("Supplement or execution changed before reading");
          this.db.query("update session_inputs set state = 'claimed', revision = revision + 1, updated_at = ?, claim_id = ?, execution_ref = ?, message_id = ?, turn_id = ?, parent_input_id = ? where input_id = ?")
            .run(time, command.claimId, command.executionRef, `msg_input_${row.input_id}`, command.turnId, command.parentInputId, row.input_id);
          row = this.db.query<InputRow, [string, string]>("select * from session_inputs where session_id = ? and input_id = ?").get(sessionId, command.inputId);
          changed = true;
        }
        if (!row || row.state !== "claimed" || row.claim_id !== command.claimId) throw new SessionInputConflictError("Input execution no longer owns its claim");
        fence = { sessionId, claimId: command.claimId };
        if (command.kind === "promote" || command.kind === "join") {
          const found = this.db.query<{ found: number }, [string]>("select 1 as found from messages where id = ?").get(row.message_id!);
          if (!found) {
            const messageId = row.message_id as MessageId;
            const turnId = row.turn_id as TurnId;
            const envelope = { time: time as TimestampMs, sessionId };
            const notice = runtimeInputNotice(row.source, row.text);
            events.push({ ...envelope, id: crypto.randomUUID(), type: "message.created", payload: { messageId, turnId, role: "user", ...(notice ? { notice } : {}) } });
            if (command.text.length || !command.images?.length) {
              events.push({ ...envelope, id: crypto.randomUUID(), type: "message.part_added", payload: { messageId, part: {
                id: `part_${row.input_id}_text` as PartId, messageId, sessionId, type: "text", text: command.text,
                ...(command.displayText ? { displayText: command.displayText } : {}),
              } } });
            }
            for (const [index, image] of (command.images ?? []).entries()) {
              events.push({ ...envelope, id: crypto.randomUUID(), type: "message.part_added", payload: { messageId, part: {
                ...image, id: `part_${row.input_id}_image_${index}` as PartId, messageId, sessionId, type: "image",
              } } });
            }
            changed = true;
          }
        } else {
          if (row.source.startsWith("agent:") && (!command.stoppedBy || row.source !== `agent:${command.stoppedBy}`)) {
            settledDelegations.push({ input_id: row.input_id, source: row.source, outcome: command.outcome });
          }
          if (command.resultMessageId) {
            // The receipt points at this execution's response, never a later
            // Session response or an earlier run's last assistant message.
            const result = this.db.query<{ found: number }, [string, string, string, string, string, number]>(`select 1 as found from messages m
              where m.id = ? and m.session_id = ? and m.role = 'assistant'
              and m.created_event_seq > (select min(e.seq) from events e, json_each(e.payload_json, '$.items') item
                where e.type = 'session.input_queue_changed' and e.session_id = m.session_id
                and json_extract(item.value, '$.inputId') = ? and json_extract(item.value, '$.executionRef') = ?
                and json_extract(item.value, '$.state') = 'claimed'
                and json_extract(item.value, '$.turnId') = ?
                and json_extract(item.value, '$.revision') <= ?)`).get(command.resultMessageId, sessionId, row.input_id, row.execution_ref!, row.turn_id!, row.revision);
            if (!result) throw new SessionInputConflictError("Result message does not belong to this input execution");
          }
          this.db.query("update session_inputs set state = 'settled', outcome = ?, error = ?, result_message_id = ?, revision = revision + 1, updated_at = ?, settled_revision = (select revision + 1 from session_dispatch where session_id = session_inputs.session_id) where input_id = ?").run(
            command.outcome, command.error?.slice(0, 2000) ?? null, command.resultMessageId ?? null, time, row.input_id,
          );
          changed = true;
        }
        input = this.get(sessionId, row.submission_id);
      } else if (command.kind === "pause" || command.kind === "resume") {
        if (command.kind === "resume" && command.expectedRevision !== undefined && this.queue(sessionId).revision !== command.expectedRevision) {
          throw new SessionInputConflictError("Input queue changed; refresh before resuming");
        }
        if (command.kind === "resume" && command.inputId !== undefined) {
          const row = this.getById(sessionId, command.inputId);
          if (!row || row.state !== "settled" || row.outcome === "completed"
            || (command.expectedInputRevision !== undefined && row.revision !== command.expectedInputRevision)) {
            throw new SessionInputConflictError("Input changed or cannot be resumed");
          }
          const revoked = this.db.query<{ found: number }, [string, string]>("select 1 as found from session_input_revocations where session_id = ? and source = ?").get(sessionId, row.source);
          if (revoked) throw new SessionInputConflictError("Input authorization was revoked");
          this.resumeInput(sessionId, row.inputId, time);
          input = this.getById(sessionId, row.inputId);
          changed = true;
        }
        const paused = command.kind === "pause" ? 1 : 0;
        this.db.query("insert or ignore into session_dispatch(session_id) values (?)").run(sessionId);
        changed = this.db.query("update session_dispatch set paused = ? where session_id = ? and (paused != ? or ? = 1)").run(paused, sessionId, paused, paused).changes > 0 || changed;
      } else if (command.kind === "archive") {
        // The archive projection cancels pending inputs. Capture their senders
        // before applying it so cancellation and delivery commit together.
        settledDelegations.push(...this.db.query<SettledDelegation, [string]>(
          "select input_id, source, 'cancelled' as outcome from session_inputs where session_id = ? and state = 'pending' and source glob 'agent:*'",
        ).all(sessionId));
        events.push({ id: command.eventId, type: "session.archived", sessionId, time: command.time, payload: { sessionId } });
      } else if (command.kind === "recover") {
        const live = this.db.query<{ found: number }, [string, number]>("select 1 as found from session_run_claims where session_id = ? and lease_expires_at > ?").get(sessionId, time);
        if (!live && this.queue(sessionId).items.some((item) => item.state === "claimed" || (!command.claimedOnly && item.state === "pending"))) {
          settledDelegations.push(...this.db.query<{ input_id: string; source: string; outcome: "interrupted" }, [string]>(
            "select input_id, source, 'interrupted' as outcome from session_inputs where session_id = ? and state = 'claimed' and source glob 'agent:*'",
          ).all(sessionId));
          const recovered = this.db.query(`update session_inputs set state = 'settled', outcome = 'interrupted', error = 'Execution was interrupted. Check the workspace before continuing; tool effects may already exist.', revision = revision + 1, updated_at = ?, settled_revision = (select revision + 1 from session_dispatch where session_id = session_inputs.session_id) where session_id = ? and state = 'claimed'`).run(time, sessionId);
          const paused = this.db.query("update session_dispatch set paused = 1 where session_id = ? and paused = 0").run(sessionId);
          changed = recovered.changes > 0 || paused.changes > 0;
          if (recovered.changes > 0) {
            const latestTurn = this.db.query<{ turn_id: string }, [string]>(`select json_extract(payload_json, '$.turnId') as turn_id from events
              where session_id = ? and type = 'turn.started' order by seq desc limit 1`).get(sessionId);
            const finished = latestTurn && this.db.query<{ found: number }, [string, string]>(`select 1 as found from events
              where session_id = ? and type = 'turn.completed' and json_extract(payload_json, '$.turnId') = ? limit 1`).get(sessionId, latestTurn.turn_id);
            if (latestTurn && !finished) events.push({ id: crypto.randomUUID(), type: "turn.completed", sessionId, time: time as TimestampMs,
              payload: { turnId: latestTurn.turn_id as TurnId, status: "failed" } });
            events.push({ id: crypto.randomUUID(), type: "session.status_changed", sessionId, time: time as TimestampMs,
              payload: { sessionId, status: "failed", reason: "input_execution_interrupted" } });
            const tools = this.db.query<{ id: string }, [string]>("select id from tool_calls where session_id = ? and status in ('pending', 'running', 'waiting_for_approval')").all(sessionId);
            for (const tool of tools) events.push({ id: crypto.randomUUID(), type: "tool.call_finished", sessionId, time: time as TimestampMs, payload: {
              callId: tool.id as import("@chili/protocol").ToolCallId, status: "failed", synthetic: true,
              error: INTERRUPTED_TOOL_ERROR,
            } });
            const approvals = this.db.query<{ id: string }, [string]>("select id from approvals where session_id = ? and status = 'pending'").all(sessionId);
            for (const approval of approvals) events.push({ id: crypto.randomUUID(), type: "approval.resolved", sessionId, time: time as TimestampMs, payload: {
              approvalId: approval.id as ApprovalId, decision: "deny",
              feedback: "Approval expired because its execution was interrupted. A new execution must be reviewed again.",
              closure: "interrupted",
            } });
          }
          const remote = this.db.query(`update session_inputs set state = 'settled', outcome = 'cancelled', error = 'Remote authorization must be renewed after runtime recovery', revision = revision + 1, updated_at = ? where session_id = ? and state = 'pending' and source like 'remote:%'`).run(time, sessionId);
          changed ||= remote.changes > 0;
        }
      } else if (command.kind === "withdraw-notice") {
        // Both observation and boundary claim use an immediate write transaction.
        // Only an unread, pending notice can lose this race to the tool result.
        changed = this.db.query(`update session_inputs set state = 'settled', outcome = 'cancelled', revision = revision + 1, updated_at = ?
          where session_id = ? and submission_id = ? and source = submission_id and source glob 'notice:*' and state = 'pending' and read_at is null`)
          .run(time, sessionId, command.source).changes > 0;
      } else {
        if (command.kind === "cancel-source") {
          this.db.query("insert or ignore into session_input_revocations(session_id, source) values (?, ?)").run(sessionId, command.source);
        }
        const cancelled = this.db.query<{ input_id: string; source: string; outcome: "cancelled" }, [string, string]>(
          `select input_id, source, 'cancelled' as outcome from session_inputs where session_id = ? and state = 'pending'
           and source glob 'agent:*' and ${command.kind === "cancel" ? "input_id" : "source"} = ?`,
        ).all(sessionId, command.kind === "cancel" ? command.inputId : command.source);
        settledDelegations.push(...cancelled);
        const result = command.kind === "cancel"
          ? this.db.query("update session_inputs set state = 'settled', outcome = 'cancelled', revision = revision + 1, updated_at = ? where session_id = ? and input_id = ? and state = 'pending' and revision = ?").run(time, sessionId, command.inputId, command.expectedRevision)
          : this.db.query("update session_inputs set state = 'settled', outcome = 'cancelled', revision = revision + 1, updated_at = ? where session_id = ? and source = ? and state = 'pending'").run(time, sessionId, command.source);
        changed = result.changes > 0;
        if (command.kind === "cancel" && !changed) throw new SessionInputConflictError("Queued input changed or has already started");
      }
      if (changed) {
        this.db.query("update session_dispatch set revision = revision + 1 where session_id = ?").run(sessionId);
        events.push({ id: crypto.randomUUID(), type: "session.input_queue_changed", sessionId, time: time as TimestampMs, payload: this.queue(sessionId) });
      }
      this.options.commit(events, fence);
      // Accept the parent's followup in the same SQLite transaction as settlement.
      // A terminal agent_wait therefore always finds either a pending notice it can
      // withdraw or one already claimed at a model boundary, including after replay.
      for (const settled of settledDelegations) {
        const notice = this.notifyAncestor(sessionId, settled, command.kind === "settle" ? command.finalResponse : undefined);
        if (notice) {
          events.push(...notice.events);
          noticeRecipients.push(notice.recipient);
        }
      }
      return { ...(input ? { input } : {}), queue: this.queue(sessionId), events, noticeRecipients };
    });
    return this.options.retry(() => {
      claimed = false;
      try { return transact.immediate(); } catch (error) {
        if (claimed && command.kind === "claim") this.options.forgetClaim(command.sessionId, command.claimId);
        throw error;
      }
    });
  }

  private assertPendingCapacity(command: SessionInputAccept, queue: RuntimeInputQueue): void {
    const pending = this.db.query<{ payload: string; content_version: number }, []>(
      "select payload, content_version from session_inputs where state = 'pending' and source not glob 'notice:*'",
    ).all();
    const sessionCount = queue.items.filter((item) => item.state === "pending" && !item.notice).length;
    const pendingBytes = pending.reduce((bytes, row) => bytes + (row.content_version === 1
      ? this.options.content?.textBytes(row.payload) ?? Buffer.byteLength(row.payload)
      : Buffer.byteLength(row.payload)), 0);
    if (sessionCount >= 128 || pending.length >= 4096 || pendingBytes + Buffer.byteLength(command.payload) > 64 * 1024 * 1024) {
      throw new SessionInputConflictError("Pending input capacity exceeded");
    }
  }

  private notifyAncestor(sessionId: SessionId, settled: SettledDelegation, final?: string) {
    const sender = settled.source.slice("agent:".length) as SessionId;
    const ancestor = this.db.query<{ child: number; path: string }, [string, string]>(`with recursive ancestors(id, path) as (
      select parent_session_id, agent_path from sessions where id = ? union
      select s.parent_session_id, a.path from sessions s join ancestors a on s.id = a.id where s.status = 'active'
    ) select parent_session_id is not null as child, a.path from sessions s join ancestors a on s.id = a.id
      where s.id = ? and s.status = 'active'`).get(sessionId, sender);
    if (!ancestor) return;
    const source = agentNoticeSource(sessionId, settled.input_id);
    const text = `Agent ${ancestor.path} finished input ${settled.input_id} (${settled.outcome}).\n`
      + (final ? `Final response:\n${final}` : "It left no final response.");
    const original = this.getById(sessionId, settled.input_id)!;
    const { noticeToolPolicy: toolPolicy } = JSON.parse(original.payload) as { noticeToolPolicy?: PersistedToolPolicy };
    const accepted = this.mutate({ kind: "accept", sessionId: sender, source, submissionId: source,
      inputId: `input_${crypto.randomUUID()}`, mode: "followup", text, payload: JSON.stringify({ sessionId: sender, text, ...(toolPolicy ? { toolPolicy } : {}) }),
    }, { sessionAccess: ancestor.child ? "child" : "root" });
    if (accepted.duplicate) return;
    return { events: accepted.events, recipient: { sessionId: sender, child: Boolean(ancestor.child) } };
  }

  private resumeInput(sessionId: SessionId, inputId: string, time: number): void {
    const revoked = this.db.query("select 1 from session_inputs i join session_input_revocations r on r.session_id = i.session_id and r.source = i.source where i.session_id = ? and i.input_id = ?").get(sessionId, inputId);
    if (revoked) throw new SessionInputConflictError("Input authorization was revoked");
    this.db.query("update session_inputs set state = 'pending', outcome = null, error = null, result_message_id = null, claim_id = null, execution_ref = null, read_at = null, resumed = 1, revision = revision + 1, updated_at = ? where session_id = ? and input_id = ?")
      .run(time, sessionId, inputId);
    // Intake can commit just before a crash. Unread supplements rejoin the
    // recovered execution; their stable message IDs prevent duplicate history.
    this.db.query("update session_inputs set state = 'pending', outcome = null, error = null, claim_id = null, execution_ref = null, revision = revision + 1, updated_at = ? where session_id = ? and parent_input_id = ? and read_at is null and state = 'settled' and not exists (select 1 from session_input_revocations r where r.session_id = session_inputs.session_id and r.source = session_inputs.source)")
      .run(time, sessionId, inputId);
  }
}

/** Recorded on tool calls whose execution a runtime restart interrupted; the model reads it as the tool result. */
export const INTERRUPTED_TOOL_ERROR = "Execution interrupted; the external outcome is unknown. Inspect current state before retrying this operation.";

function publicInput(row: InputRow): RuntimeSessionInput {
  const notice = runtimeInputNotice(row.source, row.text);
  const senderAgentPath = agentInputSender(row.source, row.text);
  return {
    inputId: row.input_id, submissionId: row.submission_id, sessionId: row.session_id as SessionId,
    mode: row.mode, state: row.state, revision: row.revision, sequence: row.sequence,
    text: row.text.slice(0, 2000), acceptedAt: row.accepted_at, updatedAt: row.updated_at,
    ...(row.read_at !== null && row.read_at !== undefined ? { readAt: row.read_at } : {}),
    ...(row.parent_input_id ? { parentInputId: row.parent_input_id } : {}),
    ...(row.execution_ref ? { executionRef: row.execution_ref } : {}),
    ...(row.message_id ? { messageId: row.message_id as MessageId } : {}),
    ...(row.turn_id ? { turnId: row.turn_id as TurnId } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}), ...(row.error ? { error: row.error } : {}),
    ...(row.result_message_id ? { resultMessageId: row.result_message_id as MessageId } : {}),
    ...(notice ? { notice } : {}),
    ...(senderAgentPath ? { senderAgentPath } : {}),
  };
}

function storedInput(row: InputRow, content?: Pick<StoredContentCodec, "storeText" | "readText" | "textBytes">): StoredSessionInput {
  const storedContent = row.content_version === 1 ? content : undefined;
  return { ...publicInput(row), payload: storedContent?.readText(row.payload) ?? row.payload, identity: storedContent?.readText(row.identity) ?? row.identity, source: row.source, resumed: row.resumed === 1, ...(row.claim_id ? { claimId: row.claim_id } : {}) };
}

// Runtime submissions contain the destination session and optional recovery ancestry.
// Other embedders may persist an opaque payload string.
function forkInputPayload(raw: string, ids: ForkIdentities): string {
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { return raw; }
  if (!payload || typeof payload !== "object" || !("sessionId" in payload)) return raw;
  payload.sessionId = ids.sessionId;
  if ("recoverySubmissionId" in payload && typeof payload.recoverySubmissionId === "string") payload.recoverySubmissionId = ids.remap("submission", payload.recoverySubmissionId);
  return JSON.stringify(payload);
}
