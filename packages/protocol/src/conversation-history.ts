import { parseRuntimeInputNotice, validateReasoningDuration } from "./runtime-validation.js";
import type { RuntimeInputNotice } from "./runtime-notice.js";
import { normalizeAgentPath, type AgentPath } from "./agent-path.js";
import type { MessageRole } from "./message.js";

export type HistoryToolDenialKind = "review" | "sandbox";

/** Display records are independent of model messages and event replay. */
export interface HistoryPart {
  id: string;
  type: string;
  text: string;
  hasMore: boolean;
  callId?: string;
  toolName?: string;
  status?: string;
  /** Observed streaming time for a reasoning part with known boundaries. */
  durationMs?: number;
  completion?: "completed" | "cancelled" | "failed";
  filename?: string;
  mimeType?: string;
  phase?: "commentary" | "final_answer";
  process?: boolean;
  subject?: string;
  errorSummary?: string;
  /** Whether the executed tool call was read-only (from tool definition/runtime metadata). */
  readOnly?: boolean;
  /** Structured denial classification persisted by the runtime (never inferred from error text). */
  denialKind?: HistoryToolDenialKind;
}
export interface HistoryMessage {
  id: string;
  sessionId: string;
  role: MessageRole;
  createdAt: number;
  turnId?: string;
  workId?: string;
  /** When the task this message belongs to was accepted, even if its first message is on an earlier page. */
  workStartedAt?: number;
  /** Settlement time of the same task, available after it finishes. */
  workEndedAt?: number;
  inputId?: string;
  submissionId?: string;
  readAt?: number;
  /** A user-role message delivered by a collaborating agent rather than a person. */
  senderAgentPath?: AgentPath;
  notice?: RuntimeInputNotice;
  parts: HistoryPart[];
  partCount?: number;
  nextPartOffset?: number;
}
export const MAX_CONVERSATION_OUTLINE_TURNS = 2000;
export const MAX_CONVERSATION_JUMP_MESSAGES = 600;
export const OUTLINE_PROMPT_CHARS = 160;
export const OUTLINE_REPLY_CHARS = 240;

export interface ConversationOutlineTurn {
  id: string;
  messageId: string;
  createdAt: number;
  prompt: string;
  reply?: string;
}
export interface ConversationOutline {
  sessionId: string;
  turns: ConversationOutlineTurn[];
  truncated?: boolean;
}
export interface ConversationPage {
  sessionId: string;
  messages: HistoryMessage[];
  nextBeforeMessageId?: string;
}
export interface HistoryTool {
  id: string;
  name: string;
  status: string;
  startedAt: number;
  updatedAt: number;
  subject?: string;
  errorSummary?: string;
  readOnly?: boolean;
  denialKind?: HistoryToolDenialKind;
}
export interface HistoryToolPage {
  sessionId: string;
  parentCallId: string;
  tools: HistoryTool[];
  nextAfterToolId?: string;
}
export interface HistoryContent {
  sessionId: string;
  id: string;
  field: "text" | "input" | "output" | "error";
  offset: number;
  text: string;
  nextOffset?: number;
}

export function parseConversationOutline(value: unknown): ConversationOutline {
  const outline = record(value);
  string(outline.sessionId);
  if (!Array.isArray(outline.turns) || outline.turns.length > MAX_CONVERSATION_OUTLINE_TURNS) throw new TypeError("Invalid outline turns");
  if (outline.truncated !== undefined && typeof outline.truncated !== "boolean") throw new TypeError("Invalid outline truncation flag");
  for (const item of outline.turns) {
    const turn = record(item);
    string(turn.id);
    string(turn.messageId);
    number(turn.createdAt);
    string(turn.prompt, OUTLINE_PROMPT_CHARS, true);
    if (turn.reply !== undefined) string(turn.reply, OUTLINE_REPLY_CHARS, true);
  }
  return value as ConversationOutline;
}

export function parseConversationPage(value: unknown): ConversationPage {
  const page = record(value);
  string(page.sessionId);
  if (!Array.isArray(page.messages) || page.messages.length > MAX_CONVERSATION_JUMP_MESSAGES) throw new TypeError("Invalid history messages");
  for (const message of page.messages) {
    parseHistoryMessage(message);
    if (message.sessionId !== page.sessionId) throw new TypeError("History message belongs to another session");
  }
  if (page.nextBeforeMessageId !== undefined) string(page.nextBeforeMessageId);
  return value as ConversationPage;
}
export function parseHistoryMessage(value: unknown): HistoryMessage {
  const message = record(value);
  string(message.id); string(message.sessionId); number(message.createdAt);
  if (!["user", "assistant", "tool", "system"].includes(String(message.role))) throw new TypeError("Invalid history role");
  if (message.turnId !== undefined) string(message.turnId);
  if (message.workId !== undefined) string(message.workId);
  if (message.workStartedAt !== undefined) number(message.workStartedAt);
  if (message.workEndedAt !== undefined) number(message.workEndedAt);
  if (message.inputId !== undefined) string(message.inputId);
  if (message.submissionId !== undefined) string(message.submissionId);
  if (message.readAt !== undefined) number(message.readAt);
  if (message.senderAgentPath !== undefined && (typeof message.senderAgentPath !== "string" || !isCanonicalAgentPath(message.senderAgentPath))) {
    throw new TypeError("Invalid history sender");
  }
  if (message.notice !== undefined) {
    if (message.role !== "user") throw new TypeError("Invalid history notice role");
    parseRuntimeInputNotice(message.notice);
  }
  if (message.partCount !== undefined) number(message.partCount);
  if (message.nextPartOffset !== undefined) number(message.nextPartOffset);
  if (!Array.isArray(message.parts) || message.parts.length > 32) throw new TypeError("Invalid history parts");
  for (const value of message.parts) {
    const part = record(value);
    string(part.id); string(part.type); string(part.text, 64_000, true);
    validateReasoningDuration(part, "history part");
    if (typeof part.hasMore !== "boolean") throw new TypeError("Invalid history part completeness");
    for (const name of ["callId", "toolName", "status", "filename", "mimeType", "subject", "errorSummary"]) if (part[name] !== undefined) string(part[name]);
    if (part.process !== undefined && typeof part.process !== "boolean") throw new TypeError("Invalid history process flag");
    if (part.readOnly !== undefined && typeof part.readOnly !== "boolean") throw new TypeError("Invalid history readOnly flag");
    if (part.denialKind !== undefined && !["review", "sandbox"].includes(String(part.denialKind))) throw new TypeError("Invalid history denialKind");
    if (part.phase !== undefined && !["commentary", "final_answer"].includes(String(part.phase))) throw new TypeError("Invalid history phase");
    if (part.completion !== undefined && !["completed", "cancelled", "failed"].includes(String(part.completion))) throw new TypeError("Invalid part completion");
  }
  return value as HistoryMessage;
}
export function parseHistoryContent(value: unknown): HistoryContent {
  const content = record(value);
  string(content.sessionId); string(content.id); number(content.offset);
  string(content.text, 32768, true);
  if (!["text", "input", "output", "error"].includes(String(content.field))) throw new TypeError("Invalid history field");
  if (content.nextOffset !== undefined) {
    number(content.nextOffset);
    if (Number(content.nextOffset) <= Number(content.offset)) throw new TypeError("History content cursor did not advance");
  }
  return value as HistoryContent;
}
export function parseHistoryToolPage(value: unknown): HistoryToolPage {
  const page = record(value);
  string(page.sessionId); string(page.parentCallId);
  if (!Array.isArray(page.tools) || page.tools.length > 50) throw new TypeError("Invalid history tools");
  for (const value of page.tools) {
    const tool = record(value);
    string(tool.id); string(tool.name); string(tool.status); number(tool.startedAt); number(tool.updatedAt);
    for (const name of ["subject", "errorSummary"]) if (tool[name] !== undefined) string(tool[name]);
    if (tool.readOnly !== undefined && typeof tool.readOnly !== "boolean") throw new TypeError("Invalid history tool readOnly flag");
    if (tool.denialKind !== undefined && !["review", "sandbox"].includes(String(tool.denialKind))) throw new TypeError("Invalid history tool denialKind");
  }
  if (page.nextAfterToolId !== undefined) string(page.nextAfterToolId);
  return value as HistoryToolPage;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid history record");
  return value as Record<string, unknown>;
}
function string(value: unknown, max = 512, empty = false): void {
  if (typeof value !== "string" || (!empty && !value) || value.length > max) throw new TypeError("Invalid history string");
}
function number(value: unknown): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new TypeError("Invalid history number");
}

function isCanonicalAgentPath(value: string): boolean {
  try { return normalizeAgentPath(value) === value; } catch { return false; }
}
