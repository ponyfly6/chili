import { escapeApprovalDisplayText, type ApprovalDecisionAction, type ApprovalId } from "@chili/protocol";
import type { ChatApprovalRow } from "@chili/sdk";
import type { TuiTheme } from "../theme/index.js";
import { charDisplayWidth } from "./markdown.js";

/**
 * Human approval card for the request-approval mode (design §6.1). The dock
 * shows the oldest decidable approval of the conversation, including those of
 * its sub-agents, with the same four buttons as the CLI.
 */

export interface ApprovalFeedbackDraft {
  approvalId: ApprovalId;
  value: string;
  submitting: boolean;
}

export interface ApprovalDockButton {
  key: string;
  action: ApprovalDecisionAction;
  label: string;
}

export const APPROVAL_ACTION_LABELS: Record<ApprovalDecisionAction, string> = {
  allow_once: "仅本次",
  allow_session: "本会话内同一命令、同一权限不再询问",
  allow_always: "总是允许（写入用户配置）",
  deny: "拒绝",
  deny_with_feedback: "拒绝并说明怎么改",
};

const ACTION_ORDER: readonly ApprovalDecisionAction[] = ["allow_once", "allow_session", "allow_always", "deny", "deny_with_feedback"];
/** Letter aliases kept from the historical dock: a once, s session, A always, x deny, f feedback. */
const LETTER_ALIASES: Record<string, ApprovalDecisionAction> = { a: "allow_once", s: "allow_session", A: "allow_always", x: "deny", f: "deny_with_feedback" };

/** Approvals that carry a card and revision; historical rows are display-only. */
export function decidableApprovals(rows: readonly ChatApprovalRow[]): ChatApprovalRow[] {
  return rows.filter((row) => row.status === "pending" && row.card !== undefined && row.revision !== undefined);
}

export function approvalDockButtons(row: ChatApprovalRow): ApprovalDockButton[] {
  const offered = row.card?.options ?? [];
  return ACTION_ORDER.filter((action) => offered.includes(action))
    .map((action, index) => ({ key: String(index + 1), action, label: APPROVAL_ACTION_LABELS[action] }));
}

/** Maps a key press to an offered action; never returns an action the card did not offer. */
export function approvalDockActionForKey(row: ChatApprovalRow, key: { name?: string; sequence?: string; shift?: boolean }): ApprovalDecisionAction | undefined {
  const typed = key.sequence && key.sequence.length === 1 ? key.sequence : key.shift && key.name === "a" ? "A" : key.name;
  if (!typed) return undefined;
  const byNumber = approvalDockButtons(row).find((button) => button.key === typed)?.action;
  const action = byNumber ?? LETTER_ALIASES[typed];
  return action && row.card?.options.includes(action) ? action : undefined;
}

interface DockLine {
  key: string;
  text: string;
  fg: string;
}

export function approvalDockLines(
  rows: readonly ChatApprovalRow[],
  width: number,
  theme: TuiTheme,
  feedback?: ApprovalFeedbackDraft,
  reviewBlocked = false,
): DockLine[] {
  const active = decidableApprovals(rows)[0];
  const card = active?.card;
  if (!active || !card) return [];
  const contentWidth = Math.max(12, width - 4);
  const text = (value: string) => escapeApprovalDisplayText(value);
  const others = decidableApprovals(rows).length - 1;
  const subAgent = card.actorSessionId !== card.rootSessionId;
  const lines: DockLine[] = [{
    key: "title",
    text: `需要批准：${text(card.toolName)}${subAgent ? `（子 Agent ${text(card.actorLabel ?? card.actorSessionId)}）` : ""}${others > 0 ? `  (+${others})` : ""}`,
    fg: theme.colors.status.pending,
  }];
  const detail = (key: string, value: string, fg = theme.colors.text.primary) => {
    lines.push(...wrap(`${active.id}:${key}`, value, contentWidth, fg));
  };
  const buttons = approvalDockButtons(active);
  const editing = feedback !== undefined && feedback.approvalId === active.id;
  const footer = () => {
    if (editing) {
      detail("feedback", `说明怎么改：${feedback.value}${feedback.submitting ? "" : "▏"}`, theme.colors.text.primary);
      lines.push({ key: "hint", text: feedback.submitting ? "提交中…" : "Enter 提交 · Esc 返回", fg: theme.colors.text.muted });
      return;
    }
    const offered = reviewBlocked ? buttons.filter((button) => button.action === "deny" || button.action === "deny_with_feedback") : buttons;
    lines.push(...wrap("hint", offered.map((button) => `${button.key} ${button.label}`).join(" · "), contentWidth, theme.colors.text.muted));
  };
  if (reviewBlocked) {
    // Compact form: approving needs the full action on screen; denying does not.
    detail("blocked", "终端太小，无法显示完整动作。放大终端后再批准；拒绝仍可用。", theme.colors.status.warning);
    footer();
    return lines;
  }
  detail("root", `根会话：${text(card.rootSessionId)}`, theme.colors.text.muted);
  detail("actor", `发起者：${subAgent ? `子 Agent ${text(card.actorLabel ?? card.actorSessionId)}（会话 ${text(card.actorSessionId)}）` : "根 Agent"}`);
  detail("action", `> ${text(card.action)}`);
  detail("cwd", `目录：${text(card.cwd)}`);
  detail("mode", `运行方式：${card.background ? "后台进程" : "前台"}`);
  detail("purpose", `目的：${card.justification?.trim() ? text(card.justification) : "（未说明）"}`);
  if (card.grants.length === 0) detail("grants", "新增权限：（无额外权限）");
  for (const [index, grant] of card.grants.entries()) detail(`grant:${index}`, `新增权限：${text(grant.label)}`);
  if (card.grants.some((grant) => grant.kind === "internet")) {
    detail("internet", "注意：公网授权允许该命令及其子进程访问任意公网地址，域名仅作说明。", theme.colors.status.warning);
  }
  detail("validity", `有效期：${card.background ? "仅限这个后台进程树，进程结束即失效" : "仅限这次调用及其子进程"}`, theme.colors.text.muted);
  footer();
  return lines;
}

export function approvalDockHeight(
  rows: readonly ChatApprovalRow[],
  width: number | undefined,
  theme: TuiTheme,
  feedback?: ApprovalFeedbackDraft,
  reviewBlocked = false,
): number {
  const lines = approvalDockLines(rows, Math.max(24, width ?? 80), theme, feedback, reviewBlocked);
  return lines.length === 0 ? 0 : lines.length + 2;
}

export function ApprovalDock(props: {
  approvals: readonly ChatApprovalRow[];
  width?: number;
  feedback?: ApprovalFeedbackDraft | undefined;
  reviewBlocked?: boolean;
  theme: TuiTheme;
}) {
  const width = Math.max(24, props.width ?? 80);
  const lines = approvalDockLines(props.approvals, width, props.theme, props.feedback, props.reviewBlocked ?? false);
  if (lines.length === 0) return null;
  return (
    <box width="100%" height={lines.length + 2} flexDirection="column" border borderStyle="single" borderColor={props.theme.colors.border.warning} paddingX={1}>
      {lines.map((line) => (
        <text key={line.key} fg={line.fg} wrapMode="none" truncate>
          {line.text}
        </text>
      ))}
    </box>
  );
}

function wrap(key: string, value: string, width: number, fg: string): DockLine[] {
  const lines: DockLine[] = [];
  for (const [paragraphIndex, paragraph] of value.split("\n").entries()) {
    let current = "";
    let currentWidth = 0;
    let lineIndex = 0;
    const push = () => {
      lines.push({ key: `${key}:${paragraphIndex}:${lineIndex}`, text: `${lineIndex === 0 ? "" : "  "}${current || " "}`, fg });
      current = "";
      currentWidth = 0;
      lineIndex += 1;
    };
    for (const char of paragraph.length > 0 ? paragraph : " ") {
      const charWidth = charDisplayWidth(char);
      if (current && currentWidth + charWidth > width - (lineIndex === 0 ? 0 : 2)) push();
      current += char;
      currentWidth += charWidth;
    }
    push();
  }
  return lines;
}
