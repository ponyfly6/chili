import {
  escapeApprovalDisplayText,
  type ApprovalCard,
  type ApprovalClosureReason,
  type ApprovalDecisionAction,
} from "@chili/protocol";
import type { RuntimeApprovalView, RuntimePendingApprovalRequest } from "@chili/sdk";
import type { DesktopApprovalDecision, DesktopApprovalResolveResult } from "../shared/contracts.js";

/**
 * Human approval cards for the request-approval mode (design §6.1, §7.1).
 * Wording follows the CLI (`apps/cli/src/approval.ts`) and the TUI
 * (`apps/tui/src/chat/ApprovalDock.tsx`) so every client asks the same thing.
 */

export interface DecidableApproval {
  id: string;
  revision: number;
  rootSessionId: string;
  createdAt: number;
  card: ApprovalCard;
}

export type ApprovalButtonTone = "primary" | "secondary" | "danger";

export interface ApprovalButton {
  action: ApprovalDecisionAction;
  label: string;
  tone: ApprovalButtonTone;
  /** Shown next to a scope that changes a tool's standing policy. */
  note?: string;
}

const ACTION_ORDER: readonly ApprovalDecisionAction[] = ["allow_once", "allow_session", "allow_always", "deny", "deny_with_feedback"];

/** Shell and file actions: the same four buttons as the CLI and the TUI. */
export const APPROVAL_ACTION_LABELS: Record<ApprovalDecisionAction, string> = {
  allow_once: "仅本次",
  allow_session: "本会话内同一命令、同一权限不再询问",
  allow_always: "总是允许（写入用户配置）",
  deny: "拒绝",
  deny_with_feedback: "拒绝并说明怎么改",
};

/** MCP calls offer three memory scopes (design §7.1). */
export const MCP_APPROVAL_ACTION_LABELS: Record<ApprovalDecisionAction, string> = {
  allow_once: "允许",
  allow_session: "本会话允许",
  allow_always: "总是允许",
  deny: "拒绝",
  deny_with_feedback: "拒绝并说明怎么改",
};

export const APPROVAL_RESOLVED_MESSAGES: Record<ApprovalDecisionAction, string> = {
  allow_once: "已批准：仅本次",
  allow_session: "已批准：本会话内同一命令、同一权限不再询问",
  allow_always: "已批准：总是允许",
  deny: "已拒绝",
  deny_with_feedback: "已拒绝：本轮将中断，说明会作为下一条输入",
};

export const APPROVAL_CLOSURE_MESSAGES: Record<ApprovalClosureReason, string> = {
  cancelled: "调用已取消",
  unavailable: "没有可交互的客户端",
  session_closed: "会话已关闭",
  host_closed: "Host 已关闭",
  interrupted: "执行已中断",
};

/** Appended by the host to MCP `prompt`-mode cards (`packages/mcp/src/approval.ts`). */
export const MCP_PROMPT_SCOPE_NOTICE = "选择「本会话允许」会在当前根会话更改此工具的逐次审批策略。「总是允许」会把此工具的策略写入用户配置。";
export const MCP_POLICY_CHANGE_NOTE = "这会修改此工具的策略";

/** Design §5 card text for a public internet grant, plus the proxy limit of §5.1. */
export const INTERNET_GRANT_WARNING = "此命令及其子进程可访问任意公网地址（经 Chili 代理，包含依赖脚本）。填写的域名仅说明用途。进程可以读取当前用户可读的所有文件，包括凭据。本机服务和局域网仍受限。";
export const INTERNET_PROXY_LIMIT = "不使用代理设置、直接建立连接的程序仍无法联网。";

export const APPROVAL_FEEDBACK_REQUIRED = "请说明希望怎么改，说明会作为下一条输入交给 Chili。";

const PREVIEW_LINES = 8;
const PREVIEW_CHARS = 600;
const MAX_IDEMPOTENCY_KEY_CHARS = 200;

/** Cards this root decides, oldest first, including those raised by its sub-agents. */
export function decidableApprovals(rows: readonly RuntimePendingApprovalRequest[], rootSessionId: string): DecidableApproval[] {
  return rows.flatMap((row) => {
    if (!row.card || row.revision === undefined) return [];
    const root = String(row.rootSessionId ?? row.card.rootSessionId);
    if (root !== rootSessionId || row.card.rootSessionId !== root) return [];
    return [{ id: row.id, revision: row.revision, rootSessionId: root, createdAt: row.createdAt, card: row.card }];
  }).sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
}

/** `allow_always` is MCP-only, so offering it identifies an MCP card. */
export function isMcpApproval(card: Pick<ApprovalCard, "options">): boolean {
  return card.options.includes("allow_always");
}

export function isMcpPromptMode(card: Pick<ApprovalCard, "options" | "action">): boolean {
  return isMcpApproval(card) && card.action.includes(MCP_PROMPT_SCOPE_NOTICE);
}

export function approvalButtons(card: Pick<ApprovalCard, "options" | "action">): ApprovalButton[] {
  const mcp = isMcpApproval(card);
  const prompt = isMcpPromptMode(card);
  const labels = mcp ? MCP_APPROVAL_ACTION_LABELS : APPROVAL_ACTION_LABELS;
  return ACTION_ORDER.filter((action) => card.options.includes(action)).map((action) => {
    const button: ApprovalButton = {
      action,
      label: labels[action],
      tone: action === "allow_once" ? "primary" : action.startsWith("allow_") ? "secondary" : "danger",
    };
    if (prompt && (action === "allow_session" || action === "allow_always")) button.note = MCP_POLICY_CHANGE_NOTE;
    else if (action === "allow_always") button.note = "写入用户配置";
    return button;
  });
}

export function approvalActionLabel(card: Pick<ApprovalCard, "options">, action: ApprovalDecisionAction): string {
  return (isMcpApproval(card) ? MCP_APPROVAL_ACTION_LABELS : APPROVAL_ACTION_LABELS)[action];
}

export interface ApprovalActor {
  subAgent: boolean;
  label: string;
  /** The issuing session, shown for sub-agents. */
  session?: string;
}

export function approvalActor(card: ApprovalCard): ApprovalActor {
  if (card.actorSessionId === card.rootSessionId) return { subAgent: false, label: "根 Agent" };
  return {
    subAgent: true,
    label: `子 Agent ${escapeApprovalDisplayText(card.actorLabel ?? card.actorSessionId)}`,
    session: escapeApprovalDisplayText(card.actorSessionId),
  };
}

export interface ApprovalActionText {
  /** Every control and bidirectional character is a visible escape. */
  full: string;
  preview: string;
  long: boolean;
}

/**
 * The exact action, with the host's MCP policy notice moved out of it. Long
 * text collapses to a preview; the full text is always one click away.
 */
export function approvalActionText(card: Pick<ApprovalCard, "action" | "options">): ApprovalActionText {
  const raw = isMcpPromptMode(card) ? card.action.replace(`\n${MCP_PROMPT_SCOPE_NOTICE}`, "").replace(MCP_PROMPT_SCOPE_NOTICE, "") : card.action;
  const full = escapeApprovalDisplayText(raw);
  const lines = full.split("\n");
  const long = lines.length > PREVIEW_LINES || full.length > PREVIEW_CHARS;
  const preview = long ? `${lines.slice(0, PREVIEW_LINES).join("\n").slice(0, PREVIEW_CHARS)}…` : full;
  return { full, preview, long };
}

export interface ApprovalGrantLine {
  kind: ApprovalCard["grants"][number]["kind"];
  label: string;
}

export function approvalGrants(card: ApprovalCard): ApprovalGrantLine[] {
  return card.grants.map((grant) => ({ kind: grant.kind, label: escapeApprovalDisplayText(grant.label) }));
}

export function approvalHasInternetGrant(card: ApprovalCard): boolean {
  return card.grants.some((grant) => grant.kind === "internet");
}

/**
 * The prominent warning for a public internet grant. The host's grant label
 * normally carries the design §5 text already; it is repeated here only when
 * the label does not, so the card never omits it.
 */
export function approvalInternetWarning(card: ApprovalCard): string[] | undefined {
  if (!approvalHasInternetGrant(card)) return undefined;
  const labelled = card.grants.some((grant) => grant.kind === "internet" && grant.label.includes("可访问任意公网地址"));
  return [...(labelled ? [] : [INTERNET_GRANT_WARNING]), INTERNET_PROXY_LIMIT];
}

export function approvalPurpose(card: ApprovalCard): string | undefined {
  return card.justification?.trim() ? escapeApprovalDisplayText(card.justification) : undefined;
}

export function approvalValidity(card: ApprovalCard): string {
  const scope = card.background ? "仅限这个后台进程树，进程结束即失效" : "仅限这次调用及其子进程";
  if (!card.options.includes("allow_session")) return scope;
  return `${scope}；选择「${approvalActionLabel(card, "allow_session")}」时，本会话内${isMcpApproval(card) ? "此工具" : "同一命令、同一权限"}不再询问`;
}

/** One key per card revision and button: a repeated click replays the same decision. */
export function approvalIdempotencyKey(approval: Pick<DecidableApproval, "id" | "revision">, action: ApprovalDecisionAction): string {
  return `desktop_${approval.revision}_${action}_${approval.id}`.slice(0, MAX_IDEMPOTENCY_KEY_CHARS);
}

export function normalizedApprovalFeedback(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed ? trimmed : undefined;
}

export interface SettledApprovalNotice {
  kind: "own" | "other" | "closed";
  text: string;
}

/**
 * What a card the person saw became once it left the pending set: their own
 * decision, another client's decision, or a closure (cancelled, session
 * closed, host restart).
 */
export function settledApprovalNotice(input: {
  card: Pick<ApprovalCard, "options">;
  ownDecision?: ApprovalDecisionAction;
  record?: Pick<RuntimeApprovalView, "status" | "decision" | "closure">;
  conflict?: string;
}): SettledApprovalNotice {
  if (input.ownDecision) return { kind: "own", text: APPROVAL_RESOLVED_MESSAGES[input.ownDecision] };
  if (input.record?.closure) return { kind: "closed", text: `审批已关闭：${APPROVAL_CLOSURE_MESSAGES[input.record.closure]}` };
  if (input.record?.status === "resolved" && input.record.decision) {
    return { kind: "other", text: `已由其他客户端处理：${approvalActionLabel(input.card, input.record.decision)}` };
  }
  if (input.conflict) return { kind: "other", text: `未生效：${input.conflict}` };
  return { kind: "closed", text: "审批已关闭" };
}

export type ApprovalSubmitOutcome =
  /** A click while a decision is in flight or already accepted; nothing was sent. */
  | { status: "ignored" }
  | { status: "submitted"; result: DesktopApprovalResolveResult }
  | { status: "failed"; message: string };

/**
 * One card's decision channel. At most one submission is in flight; once the
 * host accepted a decision (or reported that the card is gone) the card is
 * locked. A failed submission unlocks it, and a retry of the same button
 * reuses its idempotency key so the host still consumes it once.
 */
export function createApprovalSubmitter(
  approval: Pick<DecidableApproval, "id" | "revision" | "rootSessionId">,
  submit: (decision: DesktopApprovalDecision) => Promise<DesktopApprovalResolveResult>,
) {
  let state: "open" | "busy" | "locked" = "open";
  return {
    get state() { return state; },
    async decide(action: ApprovalDecisionAction, feedback?: string): Promise<ApprovalSubmitOutcome> {
      if (state !== "open") return { status: "ignored" };
      const explained = feedback === undefined ? undefined : normalizedApprovalFeedback(feedback);
      if (action === "deny_with_feedback" && !explained) return { status: "failed", message: APPROVAL_FEEDBACK_REQUIRED };
      state = "busy";
      try {
        const result = await submit({
          rootSessionId: approval.rootSessionId,
          approvalId: approval.id,
          revision: approval.revision,
          action,
          ...(explained && (action === "deny" || action === "deny_with_feedback") ? { feedback: explained } : {}),
          idempotencyKey: approvalIdempotencyKey(approval, action),
        });
        state = "locked";
        return { status: "submitted", result };
      } catch (error) {
        state = "open";
        return { status: "failed", message: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
