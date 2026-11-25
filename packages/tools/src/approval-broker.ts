import type { ApprovalDecisionAction, SessionId, ToolCallId, TurnId } from "@chili/protocol";
import type { SandboxGrantSummary } from "./sandbox/contract.js";

/**
 * Contract between the host execution gate (producer of human approval
 * requests) and the approval queue / clients (design §6.1).
 *
 * The gate calls `HumanApprovalBroker.request` OUTSIDE the dispatch slot, file
 * locks and module review timeouts (design §2.2). The broker persists
 * `approval.requested` / `approval.resolved`, exposes pending approvals to
 * SDK/HTTP/CLI/TUI clients, and resolves at most once per approval.
 */

/** `deny_with_feedback` ends the root turn; `allow_always` is MCP-only (design §7.1). */
export type HumanApprovalAction = ApprovalDecisionAction | "deny_with_feedback";

export interface HumanApprovalRequest {
  approvalId: string;
  rootSessionId: SessionId;
  rootTurnId: TurnId;
  /** Session that issued the call: the root or a sub-agent. */
  actorSessionId: SessionId;
  /** Display name and delegation path when the actor is a sub-agent. */
  actorLabel?: string;
  callId: ToolCallId;
  toolName: string;
  /** Exact action text shown on the card (full command, file path, MCP tool id). */
  action: string;
  cwd: string;
  background: boolean;
  /** Model-supplied explanation; never grants anything by itself. */
  justification?: string;
  /** Exactly what approval would open, generated from the compiled plan. */
  grants: readonly SandboxGrantSummary[];
  /** Buttons the client may offer; the broker rejects any other action. */
  options: readonly HumanApprovalAction[];
  /** Opaque, display-safe plan digest used for idempotency and audit. */
  planDigest: string;
}

export interface HumanApprovalDecision {
  action: HumanApprovalAction;
  /** Required for `deny_with_feedback`; persisted and fed back as the next user input. */
  feedback?: string;
}

export type HumanApprovalOutcome =
  | { status: "decided"; decision: HumanApprovalDecision }
  /** No interactive client can decide; the call must not run (design §6.1). */
  | { status: "unavailable"; reason: string };

export interface HumanApprovalBroker {
  /**
   * Resolves once a client decides or when no client can. Rejects with the
   * signal's reason when the call, turn or session is cancelled; the broker
   * then closes the pending approval.
   */
  request(request: HumanApprovalRequest, signal: AbortSignal): Promise<HumanApprovalOutcome>;
}
