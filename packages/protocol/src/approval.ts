import type { ApprovalId, SessionId, TurnId } from "./ids.js";
import type { ApprovalDecisionAction } from "./tool.js";
import {
  RuntimeValidationError,
  parseRuntimeArray,
  parseRuntimeBoolean,
  parseRuntimeEnum,
  parseRuntimeIdentifier,
  parseRuntimePositiveInteger,
  parseRuntimeRecord,
  parseRuntimeString,
  rejectRuntimeUnknownFields,
} from "./runtime-validation.js";

/**
 * Human approval wire contract (design §6.1, §10). The host execution gate
 * produces a request; clients render it as a card and resolve it at most once
 * through `approvalId + revision`.
 */

/** Every button a client may offer. `allow_always` is MCP-only (design §7.1). */
export const HUMAN_APPROVAL_ACTIONS = [
  "allow_once",
  "allow_session",
  "allow_always",
  "deny",
  "deny_with_feedback",
] as const satisfies readonly ApprovalDecisionAction[];

/** Why a pending approval ended without a human decision. */
export const APPROVAL_CLOSURE_REASONS = [
  /** The call, turn or nested script was cancelled. */
  "cancelled",
  /** No interactive client remained to decide. */
  "unavailable",
  /** The root session was archived, deleted or closed. */
  "session_closed",
  /** The host shut down while the approval was pending. */
  "host_closed",
  /** Recovery found the approval orphaned by an interrupted execution. */
  "interrupted",
] as const;

export type ApprovalClosureReason = typeof APPROVAL_CLOSURE_REASONS[number];

export const APPROVAL_LIMITS = {
  actionChars: 100_000,
  labelChars: 2_000,
  cwdChars: 8_192,
  justificationChars: 8_000,
  grants: 64,
  grantLabelChars: 2_000,
  planDigestChars: 512,
  feedbackChars: 8_000,
  idempotencyKeyChars: 200,
} as const;

/** Mirrors `SandboxGrantSummary` (tools/sandbox/contract.ts) without a package dependency. */
export interface ApprovalGrantSummary {
  kind: "write" | "loopback" | "unix_socket" | "lan" | "internet";
  label: string;
}

const GRANT_KINDS = ["write", "loopback", "unix_socket", "lan", "internet"] as const;

/** Display-safe fields of the broker request; everything a card needs, nothing that grants. */
export interface ApprovalCard {
  rootSessionId: SessionId;
  rootTurnId: TurnId;
  actorSessionId: SessionId;
  /** Display name and delegation path when the actor is a sub-agent. */
  actorLabel?: string;
  toolName: string;
  /** Exact action text (may contain control characters; renderers must escape them). */
  action: string;
  cwd: string;
  background: boolean;
  justification?: string;
  grants: ApprovalGrantSummary[];
  options: ApprovalDecisionAction[];
  planDigest: string;
}

/** Body of `POST /sessions/{rootId}/approvals/{id}/resolve`. */
export interface RuntimeApprovalResolveRequest {
  action: ApprovalDecisionAction;
  /** The revision the client rendered; stale cards cannot resolve a newer request. */
  revision: number;
  /** Required and non-empty for `deny_with_feedback`. */
  feedback?: string;
  /** Repeated submissions with the same key return the original outcome. */
  idempotencyKey?: string;
}

export interface RuntimeApprovalResolveResult {
  approvalId: ApprovalId;
  /** `replayed`: the same idempotency key already resolved this approval. */
  status: "resolved" | "replayed";
  decision: ApprovalDecisionAction;
  /** Revision of the resolved record (request revision + 1). */
  revision: number;
  feedback?: string;
}

/**
 * The "有效期" line of an approval card, shared by the CLI, TUI and desktop:
 * what "仅本次" covers and, when offered, what "本会话…" remembers.
 */
export function approvalValidityText(card: { background: boolean; options: readonly ApprovalDecisionAction[] }): string {
  const once = card.background ? "仅本次：这个后台进程树，进程结束即失效" : "仅本次：这次调用及其子进程";
  if (!card.options.includes("allow_session")) return once;
  // MCP cards (they offer allow_always) remember the tool; shell cards the exact command and permissions.
  const remembered = card.options.includes("allow_always") ? "本会话内此工具不再询问" : "本会话内完全相同的命令和权限不再询问";
  return `${once}；选「本会话…」：${remembered}`;
}

export function isHumanApprovalAction(value: unknown): value is ApprovalDecisionAction {
  return typeof value === "string" && (HUMAN_APPROVAL_ACTIONS as readonly string[]).includes(value);
}

export function parseApprovalGrantSummary(value: unknown, path = "grant"): ApprovalGrantSummary {
  const record = parseRuntimeRecord(value, path);
  rejectRuntimeUnknownFields(record, ["kind", "label"], path);
  return {
    kind: parseRuntimeEnum(record.kind, GRANT_KINDS, `${path}.kind`),
    label: parseRuntimeString(record.label, `${path}.label`, { maxChars: APPROVAL_LIMITS.grantLabelChars }),
  };
}

export function parseApprovalOptions(value: unknown, path = "options"): ApprovalDecisionAction[] {
  const options = parseRuntimeArray(value, (item, itemPath) => parseRuntimeEnum(item, HUMAN_APPROVAL_ACTIONS, itemPath), path);
  if (options.length === 0) throw new RuntimeValidationError(path, "must offer at least one action");
  if (new Set(options).size !== options.length) throw new RuntimeValidationError(path, "must not repeat an action");
  return options;
}

export function parseApprovalCard(value: unknown, path = "card"): ApprovalCard {
  const record = parseRuntimeRecord(value, path);
  rejectRuntimeUnknownFields(record, [
    "rootSessionId", "rootTurnId", "actorSessionId", "actorLabel", "toolName", "action", "cwd",
    "background", "justification", "grants", "options", "planDigest",
  ], path);
  const grants = parseRuntimeArray(record.grants, parseApprovalGrantSummary, `${path}.grants`);
  if (grants.length > APPROVAL_LIMITS.grants) throw new RuntimeValidationError(`${path}.grants`, `must not exceed ${APPROVAL_LIMITS.grants} items`);
  const card: ApprovalCard = {
    rootSessionId: parseRuntimeIdentifier(record.rootSessionId, `${path}.rootSessionId`) as SessionId,
    rootTurnId: parseRuntimeIdentifier(record.rootTurnId, `${path}.rootTurnId`) as TurnId,
    actorSessionId: parseRuntimeIdentifier(record.actorSessionId, `${path}.actorSessionId`) as SessionId,
    toolName: parseRuntimeIdentifier(record.toolName, `${path}.toolName`),
    action: parseRuntimeString(record.action, `${path}.action`, { maxChars: APPROVAL_LIMITS.actionChars, allowControls: true }),
    cwd: parseRuntimeString(record.cwd, `${path}.cwd`, { maxChars: APPROVAL_LIMITS.cwdChars }),
    background: parseRuntimeBoolean(record.background, `${path}.background`),
    grants,
    options: parseApprovalOptions(record.options, `${path}.options`),
    planDigest: parseRuntimeIdentifier(record.planDigest, `${path}.planDigest`),
  };
  if (record.actorLabel !== undefined) {
    card.actorLabel = parseRuntimeString(record.actorLabel, `${path}.actorLabel`, { maxChars: APPROVAL_LIMITS.labelChars });
  }
  if (record.justification !== undefined) {
    card.justification = parseRuntimeString(record.justification, `${path}.justification`, {
      allowEmpty: true, maxChars: APPROVAL_LIMITS.justificationChars,
    });
  }
  return card;
}

/**
 * Validate a client decision against the offered buttons. Returns a normalized
 * request, or throws a `RuntimeValidationError` explaining the first violation.
 */
export function parseRuntimeApprovalResolveRequest(
  value: unknown,
  path = "body",
  offered?: readonly ApprovalDecisionAction[],
): RuntimeApprovalResolveRequest {
  const record = parseRuntimeRecord(value, path);
  rejectRuntimeUnknownFields(record, ["action", "revision", "feedback", "idempotencyKey"], path);
  const action = parseRuntimeEnum(record.action, HUMAN_APPROVAL_ACTIONS, `${path}.action`);
  if (offered && !offered.includes(action)) throw new RuntimeValidationError(`${path}.action`, "is not offered by this approval");
  const request: RuntimeApprovalResolveRequest = {
    action,
    revision: parseRuntimePositiveInteger(record.revision, `${path}.revision`),
  };
  if (record.feedback !== undefined) {
    request.feedback = parseRuntimeString(record.feedback, `${path}.feedback`, { allowEmpty: true, maxChars: APPROVAL_LIMITS.feedbackChars });
  }
  const feedback = normalizeApprovalFeedback(action, request.feedback);
  if (action === "deny_with_feedback" && feedback === undefined) {
    throw new RuntimeValidationError(`${path}.feedback`, "is required for deny_with_feedback");
  }
  if (feedback === undefined) delete request.feedback;
  else request.feedback = feedback;
  if (record.idempotencyKey !== undefined) {
    request.idempotencyKey = parseRuntimeString(record.idempotencyKey, `${path}.idempotencyKey`, { maxChars: APPROVAL_LIMITS.idempotencyKeyChars });
    parseRuntimeIdentifier(request.idempotencyKey, `${path}.idempotencyKey`);
  }
  return request;
}

/** Feedback is only meaningful for denials; whitespace-only feedback is absent. */
export function normalizeApprovalFeedback(action: ApprovalDecisionAction, feedback: string | undefined): string | undefined {
  if (action !== "deny" && action !== "deny_with_feedback") return undefined;
  if (feedback === undefined) return undefined;
  const trimmed = feedback.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseRuntimeApprovalResolveResult(value: unknown, path = "response"): RuntimeApprovalResolveResult {
  const record = parseRuntimeRecord(value, path);
  const result: RuntimeApprovalResolveResult = {
    approvalId: parseRuntimeIdentifier(record.approvalId, `${path}.approvalId`) as ApprovalId,
    status: parseRuntimeEnum(record.status, ["resolved", "replayed"] as const, `${path}.status`),
    decision: parseRuntimeEnum(record.decision, HUMAN_APPROVAL_ACTIONS, `${path}.decision`),
    revision: parseRuntimePositiveInteger(record.revision, `${path}.revision`),
  };
  if (record.feedback !== undefined) {
    result.feedback = parseRuntimeString(record.feedback, `${path}.feedback`, { allowEmpty: true, maxChars: APPROVAL_LIMITS.feedbackChars });
  }
  return result;
}

/**
 * Result of `POST /sessions/{rootId}/tool-calls/{id}/correct` (design §6.2): the
 * user approved once an action the automatic reviewer denied. The tool is not
 * run; only an identical call made afterwards skips the model review, once.
 */
export interface RuntimeDeniedCallCorrectionResult {
  callId: string;
  /** `replayed`: this denial was already corrected and the approval is still unused. */
  status: "corrected" | "replayed";
  /** The conversation that made the call and receives the note. */
  actorSessionId: SessionId;
}

export function parseRuntimeDeniedCallCorrectionResult(value: unknown, path = "response"): RuntimeDeniedCallCorrectionResult {
  const record = parseRuntimeRecord(value, path);
  rejectRuntimeUnknownFields(record, ["callId", "status", "actorSessionId"], path);
  return {
    callId: parseRuntimeIdentifier(record.callId, `${path}.callId`),
    status: parseRuntimeEnum(record.status, ["corrected", "replayed"] as const, `${path}.status`),
    actorSessionId: parseRuntimeIdentifier(record.actorSessionId, `${path}.actorSessionId`) as SessionId,
  };
}

/** Validates the approval-specific optional fields of `approval.requested`. */
export function validateApprovalRequestedExtension(payload: Record<string, unknown>, path: string): void {
  if (payload.revision !== undefined) parseRuntimePositiveInteger(payload.revision, `${path}.revision`);
  if (payload.card !== undefined) parseApprovalCard(payload.card, `${path}.card`);
}

/** Validates the approval-specific optional fields of `approval.resolved`. */
export function validateApprovalResolvedExtension(payload: Record<string, unknown>, path: string): void {
  if (payload.revision !== undefined) parseRuntimePositiveInteger(payload.revision, `${path}.revision`);
  if (payload.closure !== undefined) parseRuntimeEnum(payload.closure, APPROVAL_CLOSURE_REASONS, `${path}.closure`);
  if (payload.requestKey !== undefined) {
    parseRuntimeIdentifier(payload.requestKey, `${path}.requestKey`);
  }
}

/**
 * Make an exact action safe to print: terminal controls (including CR) and
 * bidirectional overrides become visible escapes instead of being interpreted,
 * so a crafted command cannot redraw or reorder the card it is shown on.
 */
export function escapeApprovalDisplayText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`;
  });
}
