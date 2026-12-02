import type { Database } from "bun:sqlite";
import { MAX_CONVERSATION_JUMP_MESSAGES, MAX_CONVERSATION_OUTLINE_TURNS, OUTLINE_PROMPT_CHARS, OUTLINE_REPLY_CHARS, runtimeInputNotice, agentInputSender, modernizeFailureCheckpointText } from "@chili/protocol";
import type { ConversationOutline, ConversationOutlineTurn, ConversationPage, HistoryMessage, HistoryContent, HistoryToolDenialKind, HistoryToolPage, HistoryPart, MessageRole } from "@chili/protocol";
import type { StoredContentCodec } from "./content-store.js";
import { INTERRUPTED_TOOL_ERROR } from "./session-inputs.js";
import { markdownPreview } from "./markdown-preview.js";

export interface ConversationQuery { sessionId: string; beforeMessageId?: string; throughMessageId?: string; limit?: number; }
export interface HistoryMessageQuery { sessionId: string; messageId: string; partOffset?: number; }
export interface HistoryContentQuery { sessionId: string; kind: "part" | "tool"; id: string; field: HistoryContent["field"]; offset?: number; }
export interface HistoryToolsQuery { sessionId: string; parentCallId: string; afterToolId?: string; }
type MessageRow = { id: string; session_id: string; role: MessageRole; created_at: number; turn_id: string | null; created_event_seq: number };
type PartRow = { id: string; type: string; data_json: string; content_version: number; delta_event_seq: number };
const DEFAULT_MIN_PAGE_MESSAGES = 20;
const DEFAULT_MAX_PAGE_MESSAGES = 200;
const DEFAULT_PAGE_USER_TURNS = 10;
const DEFAULT_PAGE_TEXT_BUDGET_BYTES = 256_000;
const MAX_EXPLICIT_PAGE_MESSAGES = 50;
const MESSAGE_PREVIEW_BYTES = 64_000;
const OUTLINE_PREVIEW_BYTES = 4096;

function displayTextFields(limit: number): string[] {
  return ["text", "displayText", "summary"].map((field) => `'${field}', case when json_type(data_json, '$.${field}') = 'text'
    then substr(json_extract(data_json, '$.${field}'), 1, ${limit + 4}) else json_extract(data_json, '$.${field}') end`);
}

/** Keep a large jump within desktop transport budgets; full text remains available by part cursor. */
export function jumpMessageTextBudget(messages: number): number {
  return Math.min(MESSAGE_PREVIEW_BYTES, Math.floor(1_000_000 / Math.max(1, messages)));
}

type MessagePosition = Pick<MessageRow, "id" | "created_event_seq" | "created_at">;
type TaskStart = MessagePosition & { work_id: string };
const POSITION = "(m.created_event_seq, m.created_at, m.id)";
const USER_ANCHOR = "m.role = 'user' and not exists (select 1 from message_parts p where p.message_id = m.id and p.type = 'compaction')";
const WORK_ID = "coalesce(i.parent_input_id, i.input_id, m.id)";

function position(row: MessagePosition): [number, number, string] {
  return [row.created_event_seq, row.created_at, row.id];
}

export class HistoryMessageNotFoundError extends Error {
  constructor() { super("Unknown message cursor"); }
}

/** Page the materialized message index, never the size-dependent event replay window. */
export class ConversationHistoryReader {
  constructor(private readonly db: Database, private readonly content: StoredContentCodec) {}

  outline(sessionId: string): ConversationOutline {
    return this.db.transaction(() => {
      const turns: ConversationOutlineTurn[] = [];
      let end: TaskStart | undefined;
      for (const start of this.taskStarts(sessionId)) {
        if (turns.length === MAX_CONVERSATION_OUTLINE_TURNS) return { sessionId, turns: turns.reverse(), truncated: true };
        const prompt = this.taskPreview(sessionId, start, end, "user");
        const reply = this.taskPreview(sessionId, start, end, "assistant");
        turns.push({ id: start.work_id, messageId: start.id, createdAt: start.created_at, prompt: prompt ?? "",
          ...(reply !== undefined ? { reply } : {}) });
        end = start;
      }
      return { sessionId, turns: turns.reverse() };
    })();
  }

  /** Walk just the user anchors, merging adjacent receipts for the same work. */
  private *taskStarts(sessionId: string, through?: MessagePosition): Generator<TaskStart> {
    const anchors = this.db.prepare<TaskStart, (string | number)[]>(`select m.id, m.created_at, m.created_event_seq, ${WORK_ID} as work_id
      from messages m left join session_inputs i on i.session_id = m.session_id and i.message_id = m.id
      where m.session_id = ? and ${USER_ANCHOR} ${through ? `and ${POSITION} <= (?, ?, ?)` : ""}
      order by m.created_event_seq desc, m.created_at desc, m.id desc`);
    let start: TaskStart | undefined;
    try {
      for (const row of anchors.iterate(sessionId, ...(through ? position(through) : []))) {
        if (start && start.work_id !== row.work_id) yield start;
        start = row;
      }
    } finally {
      anchors.finalize();
    }
    // Before the first user anchor, message() uses the session's very first message as workId.
    const first = this.db.query<TaskStart, [string]>(`select id, created_at, created_event_seq, id as work_id
      from messages where session_id = ? order by created_event_seq, created_at, id limit 1`).get(sessionId);
    if (first && start?.id !== first.id) {
      if (start && start.work_id !== first.work_id) yield start;
      start = first;
    }
    if (start) yield start;
  }

  private taskPreview(sessionId: string, start: TaskStart, end: TaskStart | undefined, role: "user" | "assistant"): string | undefined {
    const order = role === "user" ? "asc" : "desc";
    const part = this.db.query<PartRow, (string | number)[]>(`select p.id, p.type,
      json_patch('{}', json_object(${displayTextFields(OUTLINE_PREVIEW_BYTES).join(",")})) as data_json, p.content_version, p.delta_event_seq
      from messages m join message_parts p on p.id = (
        select t.id from message_parts t where t.message_id = m.id and t.type = 'text'
        order by t.ordinal ${order}, t.id ${order} limit 1)
      where m.session_id = ? and ${role === "user" ? USER_ANCHOR : "m.role = 'assistant'"} and ${POSITION} >= (?, ?, ?) ${end ? `and ${POSITION} < (?, ?, ?)` : ""}
      order by m.created_event_seq ${order}, m.created_at ${order}, m.id ${order} limit 1`)
      .get(sessionId, ...position(start), ...(end ? position(end) : []));
    if (!part) return undefined;
    const chunk = this.partChunk(sessionId, part, 0, OUTLINE_PREVIEW_BYTES);
    return markdownPreview(chunk.text, role === "user" ? OUTLINE_PROMPT_CHARS : OUTLINE_REPLY_CHARS, chunk.nextOffset !== undefined);
  }

  page(query: ConversationQuery): ConversationPage {
    const explicitLimit = query.limit !== undefined ? Math.min(MAX_EXPLICIT_PAGE_MESSAGES, Math.max(1, query.limit)) : undefined;
    return this.db.transaction(() => {
      const cursor = query.beforeMessageId ? this.messageRow(query.sessionId, query.beforeMessageId) : undefined;
      if (query.throughMessageId !== undefined) return this.jumpPage(query.sessionId, query.throughMessageId, cursor);
      if (explicitLimit !== undefined) {
        const rows = this.db.query<MessageRow, (string | number)[]>(`select * from messages where session_id = ?
          ${cursor ? "and (created_event_seq, created_at, id) < (?, ?, ?)" : ""}
          order by created_event_seq desc, created_at desc, id desc limit ?`)
          .all(query.sessionId, ...(cursor ? [cursor.created_event_seq, cursor.created_at, cursor.id] : []), explicitLimit + 1);
        const chosen = rows.slice(0, explicitLimit).reverse();
        return { sessionId: query.sessionId, messages: chosen.map((row) => this.message(row)),
          ...(rows.length > explicitLimit && chosen[0] ? { nextBeforeMessageId: chosen[0].id } : {}) };
      }
      // Default paging aims for a handful of complete user tasks rather than cutting after 20 raw
      // tool/assistant rows, while still staying bounded by row count and preview bytes.
      const rows = this.db.query<MessageRow & { is_compaction: number }, (string | number)[]>(`select m.*,
        exists(select 1 from message_parts p where p.message_id = m.id and p.type = 'compaction') as is_compaction
        from messages m where m.session_id = ?
        ${cursor ? "and (m.created_event_seq, m.created_at, m.id) < (?, ?, ?)" : ""}
        order by m.created_event_seq desc, m.created_at desc, m.id desc limit ?`)
        .all(query.sessionId, ...(cursor ? [cursor.created_event_seq, cursor.created_at, cursor.id] : []), DEFAULT_MAX_PAGE_MESSAGES + 1);
      const selected: HistoryMessage[] = [];
      let userTurns = 0;
      let textBytes = 0;
      for (const row of rows) {
        if (selected.length >= DEFAULT_MAX_PAGE_MESSAGES) break;
        const message = this.message(row);
        selected.push(message);
        for (const part of message.parts) textBytes += Buffer.byteLength(part.text);
        if (row.role === "user" && !row.is_compaction && !message.notice && !message.senderAgentPath) userTurns += 1;
        if (selected.length >= DEFAULT_MIN_PAGE_MESSAGES && userTurns >= DEFAULT_PAGE_USER_TURNS) break;
        if (selected.length >= 20 && textBytes >= DEFAULT_PAGE_TEXT_BUDGET_BYTES) break;
      }
      const hasMore = selected.length < rows.length;
      selected.reverse();
      return { sessionId: query.sessionId, messages: selected,
        ...(hasMore && selected[0] ? { nextBeforeMessageId: selected[0].id } : {}) };
    })();
  }

  private jumpPage(sessionId: string, throughMessageId: string, cursor?: MessageRow): ConversationPage {
    const through = this.messageRow(sessionId, throughMessageId);
    const [start] = this.taskStarts(sessionId, through);
    const rows = this.db.query<MessageRow, (string | number)[]>(`select m.* from messages m
      where m.session_id = ? and ${POSITION} >= (?, ?, ?) ${cursor ? `and ${POSITION} < (?, ?, ?)` : ""}
      order by m.created_event_seq desc, m.created_at desc, m.id desc limit ?`)
      .all(sessionId, ...position(start!), ...(cursor ? position(cursor) : []), MAX_CONVERSATION_JUMP_MESSAGES).reverse();
    const first = rows[0];
    const hasOlder = first && this.db.query(`select 1 from messages m where m.session_id = ? and ${POSITION} < (?, ?, ?) limit 1`)
      .get(sessionId, ...position(first));
    const textBudget = jumpMessageTextBudget(rows.length);
    return { sessionId, messages: rows.map((row) => this.message(row, 0, textBudget)),
      ...(hasOlder ? { nextBeforeMessageId: first.id } : {}) };
  }

  messagePage(query: HistoryMessageQuery): HistoryMessage {
    return this.db.transaction(() => this.message(this.messageRow(query.sessionId, query.messageId), query.partOffset ?? 0))();
  }

  async read(query: HistoryContentQuery): Promise<HistoryContent> {
    const offset = query.offset ?? 0;
    let chunk: { text: string; nextOffset?: number };
    if (query.kind === "part") {
      if (query.field !== "text") throw new Error("Message parts expose display text only");
      const row = this.db.query<PartRow, [string, string]>("select id, type, data_json, content_version, delta_event_seq from message_parts where session_id = ? and id = ?").get(query.sessionId, query.id);
      if (!row) throw new Error("Unknown history part");
      chunk = this.partChunk(query.sessionId, row, offset, 32768);
    } else {
      if (query.field === "text") throw new Error("Invalid tool content field");
      const row = this.db.query<{ input_json: string | null; input_content_version: number; output: string | null; error: string | null; output_content_version: number }, [string, string]>(
        "select input_json, input_content_version, output, error, output_content_version from tool_calls where session_id = ? and id = ?").get(query.sessionId, query.id);
      if (!row) throw new Error("Unknown history tool");
      if (query.field === "input") {
        const stored: unknown = JSON.parse(row.input_json ?? "null");
        chunk = await this.content.jsonTextChunk(stored, offset, row.input_content_version === 1);
      } else chunk = row.output_content_version === 1 ? this.content.storedTextChunk(row[query.field] ?? "", offset) : this.content.textChunk(row[query.field] ?? "", offset);
    }
    return { sessionId: query.sessionId, id: query.id, field: query.field, offset, ...chunk };
  }

  tools(query: HistoryToolsQuery): HistoryToolPage {
    if (!this.db.query("select 1 from tool_calls where session_id = ? and id = ?").get(query.sessionId, query.parentCallId)) {
      // History can expose a tool call before the executor records its start.
      const callPart = this.db.query(`select 1 from message_parts where session_id = ? and type = 'tool_call'
        and json_extract(data_json, '$.callId') = ? limit 1`).get(query.sessionId, query.parentCallId);
      if (!callPart) throw new Error("Unknown parent tool");
      return { sessionId: query.sessionId, parentCallId: query.parentCallId, tools: [] };
    }
    let cursor = 0;
    if (query.afterToolId) {
      const row = this.db.query<{ rowid: number }, [string, string, string]>("select rowid from tool_calls where session_id = ? and parent_call_id = ? and id = ?")
        .get(query.sessionId, query.parentCallId, query.afterToolId);
      if (!row) throw new Error("Unknown tool cursor");
      cursor = row.rowid;
    }
    const rows = this.db.query<{
      id: string; tool_name: string; status: string; started_at: number; updated_at: number;
      display_subject: string | null; display_error: string | null; read_only: number | null;
      review_denial_source: string | null; denial_kind: string | null;
    }, [string, string, number]>(
      "select id, tool_name, status, started_at, updated_at, display_subject, display_error, read_only, review_denial_source, denial_kind from tool_calls where session_id = ? and parent_call_id = ? and rowid > ? order by rowid limit 51")
      .all(query.sessionId, query.parentCallId, cursor);
    const tools = rows.slice(0, 50).map((row) => ({ id: row.id, name: row.tool_name, startedAt: row.started_at, updatedAt: row.updated_at,
      ...displayToolOutcome(row.status, row.display_error, row.read_only, row.review_denial_source, row.denial_kind), ...(row.display_subject ? { subject: row.display_subject } : {}) }));
    return { sessionId: query.sessionId, parentCallId: query.parentCallId, tools,
      ...(rows.length > 50 ? { nextAfterToolId: tools.at(-1)!.id } : {}) };
  }

  private messageRow(sessionId: string, id: string): MessageRow {
    const row = this.db.query<MessageRow, [string, string]>("select * from messages where session_id = ? and id = ?").get(sessionId, id);
    if (!row) throw new HistoryMessageNotFoundError();
    return row;
  }

  private partChunk(sessionId: string, part: PartRow, offset: number, limit: number): { text: string; nextOffset?: number } {
    const stored = JSON.parse(part.data_json) as Record<string, unknown>;
    // Never hydrate opaque provider state, image bytes, or structured tool results.
    const field = stored.displayText !== undefined ? "displayText" : stored.text !== undefined ? "text" : "summary";
    const value = stored[field] ?? "";
    const baseBytes = this.content.displayTextBytes(value, part.content_version === 1);
    const deltas = field === "text" && (part.type === "text" || part.type === "reasoning")
      ? this.db.query<{ seq: number; bytes: number }, [string, string, number]>(`select seq,
          length(cast(json_extract(payload_json, '$.delta') as blob)) as bytes from events
          where session_id = ? and type = 'message.part_delta' and json_extract(payload_json, '$.partId') = ?
          and seq > ? and json_extract(payload_json, '$.field') = 'text'
          and json_type(payload_json, '$.delta') = 'text' order by seq`).all(sessionId, part.id, part.delta_event_seq)
      : [];
    const total = baseBytes + deltas.reduce((sum, delta) => sum + delta.bytes, 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > total) throw new RangeError("Invalid content offset");
    if (offset === total) return { text: "" };
    if (limit < 4) return { text: "", nextOffset: offset };
    let text = "";
    let position = offset;
    let remaining = limit;
    if (position < baseBytes) {
      const chunk = this.content.textChunk(value, position, remaining, part.content_version === 1);
      text = chunk.text;
      const bytes = Buffer.byteLength(text);
      position += bytes; remaining -= bytes;
      if (chunk.nextOffset !== undefined) return { text, nextOffset: position };
    }
    let start = baseBytes;
    for (const delta of deltas) {
      if (remaining < 4) break;
      if (position >= start + delta.bytes) { start += delta.bytes; continue; }
      const row = this.db.query<{ bytes: Uint8Array }, [number, number, number]>(
        "select substr(cast(json_extract(payload_json, '$.delta') as blob), ?, ?) as bytes from events where seq = ?")
        .get(position - start + 1, remaining + 4, delta.seq)!;
      const bytes = Buffer.from(row.bytes);
      if ((bytes[0]! & 0xc0) === 0x80) throw new RangeError("Content cursor is inside a UTF-8 character");
      let end = Math.min(remaining, bytes.length);
      while (end < bytes.length && end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
      text += bytes.subarray(0, end).toString("utf8");
      position += end; remaining -= end;
      if (position < start + delta.bytes) break;
      start += delta.bytes;
    }
    return { text, ...(position < total ? { nextOffset: position } : {}) };
  }

  private message(row: MessageRow, offset = 0, textBudget = MESSAGE_PREVIEW_BYTES): HistoryMessage {
    // Project legacy inline rows inside SQLite too: image/provider/tool bodies
    // must not be transferred or JSON-decoded merely to list a message.
    const fields = displayTextFields(textBudget);
    fields.push(...["callId", "toolName", "status", "completion", "filename", "mimeType", "phase", "synthetic"].map((field) => `'${field}', json_extract(data_json, '$.${field}')`));
    fields.push("'durationMs', case when type = 'reasoning' and json_type(data_json, '$.durationMs') = 'integer' then json_extract(data_json, '$.durationMs') end");
    const rows = this.db.query<PartRow, [string, number]>(`select id, type,
      json_patch('{}', json_object(${fields.join(",")})) as data_json, content_version, delta_event_seq
      from message_parts where message_id = ? order by ordinal, id limit 33 offset ?`).all(row.id, offset);
    let remaining = textBudget;
    const contextSummary = Boolean(this.db.query("select 1 from message_parts where message_id = ? and type = 'compaction' limit 1").get(row.id));
    const parts = rows.slice(0, 32).map((part): HistoryPart => {
      const stored = JSON.parse(part.data_json) as Record<string, unknown>;
      if (part.type === "tool_call" || part.type === "tool_result") {
        const callId = String(stored.callId);
        const tool = this.db.query<{
          tool_name: string; status: string; display_subject: string | null; display_error: string | null;
          read_only: number | null; review_denial_source: string | null; denial_kind: string | null;
        }, [string, string]>("select tool_name, status, display_subject, display_error, read_only, review_denial_source, denial_kind from tool_calls where session_id = ? and id = ?").get(row.session_id, callId);
        let delivery = "";
        if (tool?.tool_name === "present_file" && tool.status === "completed") {
          const result = this.db.query<{ output: string | null; output_content_version: number }, [string, string]>("select output, output_content_version from tool_calls where session_id = ? and id = ?").get(row.session_id, callId);
          if (result?.output) {
            const storedOutput: unknown = result.output_content_version === 1 ? JSON.parse(result.output) : result.output;
            const output = result.output_content_version === 1 ? this.content.resolveBounded(storedOutput, 4000) : storedOutput;
            if (typeof output === "string" && Buffer.byteLength(output) <= Math.min(4000, remaining)) delivery = output;
          }
        }
        remaining -= Buffer.byteLength(delivery);
        return { id: part.id, type: part.type, text: delivery, hasMore: true, callId,
          toolName: tool?.tool_name ?? String(stored.toolName ?? "tool"),
          ...displayToolOutcome(tool?.status ?? String(stored.status ?? "completed"), tool?.display_error ?? null, tool?.read_only ?? null, tool?.review_denial_source ?? null, tool?.denial_kind ?? null),
          ...(tool?.display_subject ? { subject: tool.display_subject } : {}) };
      }
      const chunk = this.partChunk(row.session_id, part, 0, remaining);
      remaining -= Buffer.byteLength(chunk.text);
      const text = stored.synthetic === 1 && part.type === "text" ? modernizeFailureCheckpointText(chunk.text) : chunk.text;
      return { id: part.id, type: part.type, ...(contextSummary ? { process: true } : {}), text, hasMore: chunk.nextOffset !== undefined,
        ...(typeof stored.durationMs === "number" && Number.isSafeInteger(stored.durationMs) && stored.durationMs >= 0 ? { durationMs: stored.durationMs } : {}),
        ...(stored.phase === "commentary" || stored.phase === "final_answer" ? { phase: stored.phase } : {}),
        ...(["completed", "cancelled", "failed"].includes(String(stored.completion)) ? { completion: stored.completion as NonNullable<HistoryPart["completion"]> } : {}),
        ...(typeof stored.filename === "string" && stored.filename ? { filename: stored.filename.slice(0, 512) } : {}),
        ...(typeof stored.mimeType === "string" && stored.mimeType ? { mimeType: stored.mimeType.slice(0, 512) } : {}) };
    });
    // A page may start in the middle of a task. Find only its nearest user
    // anchor using the message index; never load preceding conversation bodies.
    const anchor = this.db.query<{ work_id: string; work_started_at: number; work_ended_at: number | null }, [string, number, number, string]>(`select ${WORK_ID} as work_id,
      coalesce(parent.accepted_at, i.accepted_at, m.created_at) as work_started_at,
      case when coalesce(parent.state, i.state) = 'settled' then coalesce(parent.updated_at, i.updated_at)
        when i.input_id is null then (
          select e.time from events e where e.session_id = m.session_id and e.type = 'session.status_changed'
            and e.seq > m.created_event_seq and json_extract(e.payload_json, '$.status') in ('idle', 'cancelled', 'failed')
            and e.seq < coalesce((select min(n.created_event_seq) from messages n where n.session_id = m.session_id
              and n.role = 'user' and n.created_event_seq > m.created_event_seq and not exists
              (select 1 from message_parts p where p.message_id = n.id and p.type = 'compaction')), 9223372036854775807)
            and exists (select 1 from messages step where step.turn_id = json_extract(e.payload_json, '$.turnId')
              and step.session_id = m.session_id and step.created_event_seq between m.created_event_seq and e.seq
              and (step.role = 'assistant' or step.id = m.id))
          order by e.seq limit 1)
        end as work_ended_at
      from messages m left join session_inputs i on i.session_id = m.session_id and i.message_id = m.id
      left join session_inputs parent on parent.session_id = m.session_id and parent.input_id = i.parent_input_id
      where m.session_id = ? and ${USER_ANCHOR} and ${POSITION} <= (?, ?, ?) order by m.created_event_seq desc, m.created_at desc, m.id desc limit 1`)
      .get(row.session_id, row.created_event_seq, row.created_at, row.id);
    const first = anchor ? undefined : this.db.query<{ id: string; created_at: number }, [string]>("select id, created_at from messages where session_id = ? order by created_event_seq, created_at, id limit 1").get(row.session_id);
    const workId = anchor?.work_id ?? first?.id;
    const workStartedAt = anchor?.work_started_at ?? first?.created_at;
    const receipt = row.role === "user" ? this.db.query<{ input_id: string; submission_id: string; read_at: number | null; source: string; text: string }, [string, string]>(
      "select input_id, submission_id, read_at, source, text from session_inputs where session_id = ? and message_id = ?").get(row.session_id, row.id) : undefined;
    const notice = receipt && runtimeInputNotice(receipt.source, receipt.text);
    const senderAgentPath = receipt ? agentInputSender(receipt.source, receipt.text) : undefined;
    const partCount = this.db.query<{ count: number }, [string]>("select count(*) as count from message_parts where message_id = ?").get(row.id)!.count;
    return { id: row.id, partCount, sessionId: row.session_id, role: row.role, createdAt: row.created_at,
      ...(workId ? { workId } : {}), ...(workStartedAt !== undefined ? { workStartedAt } : {}), ...(receipt ? { inputId: receipt.input_id, submissionId: receipt.submission_id } : {}),
      ...(anchor?.work_ended_at != null ? { workEndedAt: anchor.work_ended_at } : {}),
      ...(receipt?.read_at != null ? { readAt: receipt.read_at } : {}),
      ...(notice ? { notice } : {}),
      ...(senderAgentPath ? { senderAgentPath } : {}),
      ...(row.turn_id ? { turnId: row.turn_id } : {}), parts,
      ...(rows.length > 32 ? { nextPartOffset: offset + 32 } : {}) };
  }
}

/**
 * A tool cut off by a runtime restart reads as interrupted, not as a failure; its error is a
 * note to the model, not a summary for the person.
 */
function displayToolOutcome(
  status: string,
  displayError: string | null,
  readOnly: number | null = null,
  reviewDenialSource: string | null = null,
  denialKind: string | null = null,
): { status: string; errorSummary?: string; readOnly?: boolean; denialKind?: HistoryToolDenialKind } {
  const readOnlyFlag = readOnly === 1 ? true : readOnly === 0 ? false : undefined;
  if (status === "failed" && displayError === INTERRUPTED_TOOL_ERROR.slice(0, 320)) {
    return { status: "interrupted", ...(readOnlyFlag !== undefined ? { readOnly: readOnlyFlag } : {}) };
  }
  const resolvedDenialKind: HistoryToolDenialKind | undefined = denialKind === "review" || denialKind === "sandbox"
    ? denialKind
    : status === "rejected" || reviewDenialSource
      ? "review"
      : undefined;
  return {
    status,
    ...(displayError ? { errorSummary: displayError } : {}),
    ...(readOnlyFlag !== undefined ? { readOnly: readOnlyFlag } : {}),
    ...(resolvedDenialKind ? { denialKind: resolvedDenialKind } : {}),
  };
}
