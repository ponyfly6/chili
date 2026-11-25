import { useEffect, useRef, useState } from "react";
import type { ApprovalDecisionAction } from "@chili/protocol";
import type { RuntimeApprovalView } from "@chili/sdk";
import type { DesktopApprovalDecision, DesktopApprovalResolveResult } from "../shared/contracts.js";
import {
  APPROVAL_FEEDBACK_REQUIRED,
  approvalActionText,
  approvalActor,
  approvalButtons,
  approvalGrants,
  approvalInternetWarning,
  approvalPurpose,
  createApprovalSubmitter,
  approvalValidity,
  isMcpPromptMode,
  normalizedApprovalFeedback,
  settledApprovalNotice,
  type DecidableApproval,
} from "./approval-card-model.js";
import "./approval-card.css";

export interface ApprovalDockProps {
  /** Pending decidable cards of this root conversation, oldest first. */
  approvals: readonly DecidableApproval[];
  /** The runtime's approval records, used to explain why a card left. */
  records: Readonly<Record<string, RuntimeApprovalView | undefined>>;
  disabled: boolean;
  resolve(decision: DesktopApprovalDecision): Promise<DesktopApprovalResolveResult>;
}

interface Seen {
  approval: DecidableApproval;
  own?: ApprovalDecisionAction;
  conflict?: string;
}

/**
 * Shows the oldest card of the conversation (with a count of the rest), and
 * keeps a short notice for a card that another client decided or that closed
 * while the person was looking at it (design §6.1 多端与恢复).
 */
export function ApprovalDock({ approvals, records, disabled, resolve }: ApprovalDockProps) {
  const [seen, setSeen] = useState<Record<string, Seen>>({});
  const [dismissed, setDismissed] = useState<Record<string, true>>({});
  const active = approvals[0];
  useEffect(() => {
    if (!active || seen[active.id]?.approval.revision === active.revision) return;
    setSeen((current) => ({ ...current, [active.id]: { ...current[active.id], approval: active } }));
  }, [active, seen]);
  const pendingIds = new Set(approvals.map((approval) => approval.id));
  const settled = Object.entries(seen).filter(([id, entry]) => !pendingIds.has(id) && !dismissed[id] && !entry.own);
  if (!active && settled.length === 0) return null;
  return <div className="blocking-dock approval-dock">
    {settled.map(([id, entry]) => {
      const record = records[id];
      const notice = settledApprovalNotice({ card: entry.approval.card, ...(record ? { record } : {}), ...(entry.conflict ? { conflict: entry.conflict } : {}) });
      return <section key={id} className={`request-card approval-card approval-card-settled is-${notice.kind}`} aria-label="审批已结束" role="status">
        <p className="approval-settled-text">{notice.text}</p>
        <button type="button" className="secondary" onClick={() => setDismissed((current) => ({ ...current, [id]: true }))}>知道了</button>
      </section>;
    })}
    {active ? <ApprovalCardView key={`${active.id}:${active.revision}`} approval={active} remaining={approvals.length - 1} disabled={disabled}
      submit={async (decision) => {
        const result = await resolve(decision);
        setSeen((current) => ({ ...current, [active.id]: {
          approval: active,
          ...("decision" in result ? { own: result.decision } : { conflict: result.message }),
        } }));
        return result;
      }} /> : null}
  </div>;
}

type Phase =
  | { kind: "choosing" }
  | { kind: "feedback"; text: string; error?: string }
  | { kind: "submitting"; action: ApprovalDecisionAction }
  | { kind: "submitted"; action: ApprovalDecisionAction }
  /** Another client decided first or the approval closed; the dock explains it once the card leaves. */
  | { kind: "superseded"; message: string }
  | { kind: "failed"; action: ApprovalDecisionAction; message: string; feedback?: string };

function ApprovalCardView({ approval, remaining, disabled, submit }: {
  approval: DecidableApproval;
  remaining: number;
  disabled: boolean;
  submit(decision: DesktopApprovalDecision): Promise<DesktopApprovalResolveResult>;
}) {
  const { card } = approval;
  const [phase, setPhase] = useState<Phase>({ kind: "choosing" });
  const [expanded, setExpanded] = useState(false);
  // State updates are asynchronous; the submitter closes the double-click window.
  const submitter = useRef(createApprovalSubmitter(approval, submit)).current;
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const actor = approvalActor(card);
  const action = approvalActionText(card);
  const purpose = approvalPurpose(card);
  const grants = approvalGrants(card);
  const buttons = approvalButtons(card);
  const promptMode = isMcpPromptMode(card);
  const internetWarning = approvalInternetWarning(card);
  const busy = disabled || phase.kind === "submitting" || phase.kind === "submitted" || phase.kind === "superseded";
  useEffect(() => { if (phase.kind === "feedback") feedbackRef.current?.focus(); }, [phase.kind]);

  async function decide(chosen: ApprovalDecisionAction, feedback?: string) {
    if (disabled || submitter.state !== "open") return;
    setPhase({ kind: "submitting", action: chosen });
    const outcome = await submitter.decide(chosen, feedback);
    if (outcome.status === "ignored") return;
    // A conflict leaves the card to the dock's settled notice; keep buttons closed.
    if (outcome.status === "submitted") {
      setPhase("decision" in outcome.result ? { kind: "submitted", action: outcome.result.decision } : { kind: "superseded", message: outcome.result.message });
    } else setPhase({ kind: "failed", action: chosen, message: outcome.message, ...(feedback ? { feedback } : {}) });
  }

  return <section className="request-card approval-card" aria-label="需要你的批准">
    <header className="approval-card-heading">
      <span className="approval-card-title">需要你的批准{remaining > 0 ? <small>还有 {remaining} 项待批准</small> : null}</span>
      <span className="approval-card-tool">{card.toolName}</span>
    </header>
    <dl className="approval-facts">
      <div><dt>根会话</dt><dd><code>{approval.rootSessionId}</code></dd></div>
      <div><dt>发起者</dt><dd>{actor.subAgent ? <><span className="approval-subagent-badge">子 Agent</span>{actor.label.replace(/^子 Agent /u, "")}<small>会话 {actor.session}</small></> : actor.label}</dd></div>
      <div className="approval-action"><dt>动作</dt><dd>
        <pre aria-label="完整动作">{expanded || !action.long ? action.full : action.preview}</pre>
        {action.long ? <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "展开完整动作"}</button> : null}
      </dd></div>
      <div><dt>目录</dt><dd><code>{card.cwd}</code></dd></div>
      <div><dt>运行方式</dt><dd>{card.background ? "后台进程" : "前台"}</dd></div>
      <div><dt>目的<small>模型提供</small></dt><dd>{purpose ?? "（未说明）"}</dd></div>
      <div><dt>新增权限</dt><dd>
        {grants.length ? <ul className="approval-grants">{grants.map((grant, index) => <li key={index} className={`grant-${grant.kind}`}>{grant.label}</li>)}</ul> : "（无额外权限）"}
      </dd></div>
      <div><dt>有效期</dt><dd>{approvalValidity(card)}</dd></div>
    </dl>
    {internetWarning ? <div className="approval-warning" role="note"><strong>公网授权：可访问任意公网地址</strong>{internetWarning.map((line) => <p key={line}>{line}</p>)}</div> : null}
    {promptMode ? <p className="approval-policy-note" role="note">此工具设为每次都要批准。选择「本会话允许」或「总是允许」会修改此工具的策略。</p> : null}
    {phase.kind === "feedback" ? <form className="approval-feedback" onSubmit={(event) => {
      event.preventDefault();
      const feedback = normalizedApprovalFeedback(phase.text);
      if (!feedback) { setPhase({ ...phase, error: APPROVAL_FEEDBACK_REQUIRED }); return; }
      void decide("deny_with_feedback", feedback);
    }}>
      <label><span>说明怎么改</span><textarea ref={feedbackRef} aria-label="说明怎么改" rows={3} maxLength={8_000} value={phase.text}
        onChange={(event) => setPhase({ kind: "feedback", text: event.target.value })} placeholder="例如：只写工作区里的文件，不要访问网络。" /></label>
      {phase.error ? <p className="field-error" role="alert">{phase.error}</p> : <p className="approval-feedback-hint">提交后本轮会中断，说明会作为下一条输入。</p>}
      <div className="request-actions">
        <button type="button" className="secondary" onClick={() => setPhase({ kind: "choosing" })}>返回</button>
        <button type="submit" className="danger" disabled={disabled || !normalizedApprovalFeedback(phase.text)}>提交说明并拒绝</button>
      </div>
    </form> : <div className="request-actions approval-actions">
      {buttons.map((button) => <span key={button.action} className="approval-button">
        <button type="button" className={button.tone} disabled={busy}
          onClick={() => button.action === "deny_with_feedback" ? setPhase({ kind: "feedback", text: phase.kind === "failed" ? phase.feedback ?? "" : "" }) : void decide(button.action)}>
          {phase.kind === "submitting" && phase.action === button.action ? "正在提交…" : button.label}
        </button>
        {button.note ? <small>{button.note}</small> : null}
      </span>)}
    </div>}
    {phase.kind === "submitted" ? <p className="approval-status" role="status">已提交，等待 Chili 继续…</p> : null}
    {phase.kind === "superseded" ? <p className="approval-status" role="status">未生效：{phase.message}</p> : null}
    {phase.kind === "failed" ? <p className="field-error" role="alert">提交失败，可重试：{phase.message}</p> : null}
  </section>;
}
