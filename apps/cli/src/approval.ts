import {
  escapeApprovalDisplayText,
  type ApprovalClosureReason,
  type ApprovalDecisionAction,
  type SessionId,
} from "@chili/protocol";
import type {
  ApprovalClientRegistration,
  HumanApprovalClosedNotice,
  PendingHumanApproval,
  ResolveHumanApprovalInput,
  ResolveHumanApprovalResult,
} from "@chili/tools";

/**
 * Interactive CLI approval cards (design §6.1). Attached only for an
 * interactive terminal REPL; one-shot, `--json` and piped runs never attach,
 * so the request-approval mode reports `unavailable` there.
 */

export interface CliApprovalQueue {
  attachClient(registration: ApprovalClientRegistration): { readonly id: string; detach(): void };
  resolve(input: ResolveHumanApprovalInput): Promise<ResolveHumanApprovalResult>;
}

/** The subset of `readline/promises` Interface used for both the REPL and cards. */
export interface CliQuestioner {
  question(query: string, options: { signal: AbortSignal }): Promise<string>;
}

export interface CliApprovalPrompterOptions {
  approvals: CliApprovalQueue;
  rootSessionId: SessionId;
  readline: CliQuestioner;
  write(text: string): void;
  createKey?: () => string;
}

export interface CliApprovalPrompter {
  /**
   * Ask a REPL question that yields to approval cards: a card arriving while
   * the prompt waits cancels the prompt, is answered, and the prompt is asked
   * again. Typed answers therefore never reach the wrong question.
   */
  question(query: string, signal: AbortSignal): Promise<string>;
  /** Resolves when no card is queued or being answered. */
  idle(): Promise<void>;
  close(): void;
}

export const CLI_APPROVAL_ACTION_LABELS: Record<ApprovalDecisionAction, string> = {
  allow_once: "仅本次",
  allow_session: "本会话内同一命令、同一权限不再询问",
  allow_always: "总是允许（写入用户配置）",
  deny: "拒绝",
  deny_with_feedback: "拒绝并说明怎么改",
};

const ACTION_ORDER: readonly ApprovalDecisionAction[] = ["allow_once", "allow_session", "allow_always", "deny", "deny_with_feedback"];

const RESOLVED_MESSAGES: Record<ApprovalDecisionAction, string> = {
  allow_once: "已批准：仅本次",
  allow_session: "已批准：本会话内同一命令、同一权限不再询问",
  allow_always: "已批准：总是允许",
  deny: "已拒绝",
  deny_with_feedback: "已拒绝：本轮将中断，说明会作为下一条输入",
};

const CLOSURE_MESSAGES: Record<ApprovalClosureReason, string> = {
  cancelled: "调用已取消",
  unavailable: "没有可交互的客户端",
  session_closed: "会话已关闭",
  host_closed: "Host 已关闭",
  interrupted: "执行已中断",
};

const KEYWORDS: Record<string, ApprovalDecisionAction> = {
  y: "allow_once", yes: "allow_once", once: "allow_once",
  s: "allow_session", session: "allow_session",
  a: "allow_always", always: "allow_always",
  n: "deny", no: "deny", deny: "deny",
  f: "deny_with_feedback", feedback: "deny_with_feedback",
};

/** Ordered buttons with their number keys, limited to what the request offers. */
export function cliApprovalChoices(approval: Pick<PendingHumanApproval, "options">): Array<{ key: string; action: ApprovalDecisionAction }> {
  return ACTION_ORDER.filter((action) => approval.options.includes(action))
    .map((action, index) => ({ key: String(index + 1), action }));
}

export function parseCliApprovalChoice(answer: string, approval: Pick<PendingHumanApproval, "options">): ApprovalDecisionAction | undefined {
  const normalized = answer.trim().toLowerCase();
  if (!normalized) return undefined;
  const byKey = cliApprovalChoices(approval).find((choice) => choice.key === normalized)?.action;
  const action = byKey ?? KEYWORDS[normalized];
  return action && approval.options.includes(action) ? action : undefined;
}

/** Render every fact the user needs to decide; all model-derived text is escaped. */
export function formatCliApprovalCard(approval: PendingHumanApproval): string {
  const text = (value: string) => escapeApprovalDisplayText(value);
  const actor = approval.actorSessionId === approval.rootSessionId
    ? "根 Agent"
    : `子 Agent ${text(approval.actorLabel ?? approval.actorSessionId)}（会话 ${text(approval.actorSessionId)}）`;
  const lines = [
    "",
    "──────── 需要你的批准 ────────",
    `根会话：${text(approval.rootSessionId)}`,
    `发起者：${actor}`,
    `动作（${text(approval.toolName)}）：`,
    ...text(approval.action).split("\n").map((line) => `  ${line}`),
    `目录：${text(approval.cwd)}`,
    `运行方式：${approval.background ? "后台进程" : "前台"}`,
    `目的：${approval.justification?.trim() ? text(approval.justification) : "（未说明）"}`,
    "新增权限：",
    ...(approval.grants.length > 0
      ? approval.grants.map((grant) => `  - ${text(grant.label)}`)
      : ["  - （无额外权限）"]),
  ];
  if (approval.grants.some((grant) => grant.kind === "internet")) {
    lines.push("  注意：公网授权允许该命令及其子进程访问任意公网地址，域名仅作说明。");
  }
  lines.push(`有效期：${approval.background ? "仅限这个后台进程树，进程结束即失效" : "仅限这次调用及其子进程"}`
    + (approval.options.includes("allow_session") ? "；选择「本会话」时，本会话内同一命令、同一权限不再询问" : ""));
  lines.push(cliApprovalChoices(approval).map((choice) => `[${choice.key}] ${CLI_APPROVAL_ACTION_LABELS[choice.action]}`).join("  "));
  return lines.join("\n");
}

class PreemptedForApproval extends Error {
  override readonly name = "PreemptedForApproval";
}

export function attachCliApprovalPrompter(options: CliApprovalPrompterOptions): CliApprovalPrompter {
  const queue: PendingHumanApproval[] = [];
  const idleWaiters: Array<() => void> = [];
  let active: { approval: PendingHumanApproval; abort: AbortController; resolving: boolean } | undefined;
  let replAsk: AbortController | undefined;
  let closed = false;
  let pumping = false;
  const createKey = options.createKey ?? (() => `cli_${crypto.randomUUID()}`);

  const isIdle = () => !active && queue.length === 0;
  const settleIdle = () => {
    if (!isIdle()) return;
    for (const waiter of idleWaiters.splice(0)) waiter();
  };

  const handle = options.approvals.attachClient({ interactive: true,
    rootSessionId: options.rootSessionId,
    kind: "cli",
    onRequest(approval) {
      if (closed) return;
      queue.push(approval);
      replAsk?.abort(new PreemptedForApproval("approval card"));
      void pump();
    },
    onClosed(notice) {
      if (active?.approval.approvalId === notice.approvalId) {
        if (!active.resolving) {
          options.write(`\n[approval] ${closedMessage(notice)}\n`);
          active.abort.abort(new Error("approval closed"));
        }
        return;
      }
      const index = queue.findIndex((item) => item.approvalId === notice.approvalId);
      if (index >= 0) queue.splice(index, 1);
      settleIdle();
    },
  });

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      // Let a cancelled REPL question settle before the card takes the terminal.
      await new Promise<void>((resolve) => setImmediate(resolve));
      while (!closed && !active && queue.length > 0) {
        const approval = queue.shift()!;
        active = { approval, abort: new AbortController(), resolving: false };
        try {
          await answerCard(active);
        } finally {
          active = undefined;
        }
      }
    } finally {
      pumping = false;
      settleIdle();
    }
  }

  async function answerCard(current: NonNullable<typeof active>): Promise<void> {
    const { approval } = current;
    options.write(`${formatCliApprovalCard(approval)}\n`);
    const key = createKey();
    try {
      for (;;) {
        const answer = await options.readline.question("选择 > ", { signal: current.abort.signal });
        const action = parseCliApprovalChoice(answer, approval);
        if (!action) {
          options.write(`请输入 ${cliApprovalChoices(approval).map((choice) => choice.key).join("/")}\n`);
          continue;
        }
        let feedback: string | undefined;
        if (action === "deny_with_feedback") {
          while (!feedback) {
            feedback = (await options.readline.question("说明怎么改 > ", { signal: current.abort.signal })).trim() || undefined;
            if (!feedback) options.write("说明不能为空。\n");
          }
        }
        current.resolving = true;
        let result: ResolveHumanApprovalResult;
        try {
          result = await options.approvals.resolve({
            rootSessionId: approval.rootSessionId,
            approvalId: approval.approvalId,
            revision: approval.revision,
            action,
            ...(feedback ? { feedback } : {}),
            idempotencyKey: key,
          });
        } catch (error) {
          current.resolving = false;
          options.write(`[approval] 提交失败，可重试：${error instanceof Error ? error.message : String(error)}\n`);
          continue;
        }
        switch (result.status) {
          case "resolved":
          case "replayed":
            options.write(`[approval] ${RESOLVED_MESSAGES[result.decision.action]}\n`);
            return;
          case "invalid":
            current.resolving = false;
            options.write(`[approval] ${result.message}\n`);
            continue;
          case "conflict":
            options.write("[approval] 未生效：该审批已被处理或已关闭\n");
            return;
          default:
            options.write(`[approval] 未生效：${result.message}\n`);
        }
        return;
      }
    } catch (error) {
      if (current.abort.signal.aborted || closed) return;
      throw error;
    }
  }

  const idle = (): Promise<void> => {
    if (isIdle() && !pumping) return Promise.resolve();
    return new Promise<void>((resolve) => idleWaiters.push(resolve));
  };

  return {
    async question(query, signal) {
      for (;;) {
        await idle();
        const ask = new AbortController();
        replAsk = ask;
        try {
          return await options.readline.question(query, { signal: AbortSignal.any([signal, ask.signal]) });
        } catch (error) {
          if (ask.signal.aborted && !signal.aborted) {
            options.write("\n");
            continue;
          }
          throw error;
        } finally {
          if (replAsk === ask) replAsk = undefined;
        }
      }
    },
    idle,
    close() {
      if (closed) return;
      closed = true;
      handle.detach();
      queue.length = 0;
      active?.abort.abort(new Error("CLI approval prompter closed"));
      for (const waiter of idleWaiters.splice(0)) waiter();
    },
  };
}

function closedMessage(notice: HumanApprovalClosedNotice): string {
  if (notice.closure) return `审批已关闭：${CLOSURE_MESSAGES[notice.closure]}`;
  return `审批已由其他客户端处理：${notice.decision ? CLI_APPROVAL_ACTION_LABELS[notice.decision.action] : "未知"}`;
}

/** Interactive approvals need a human at a terminal on both ends. */
export function isInteractiveCliTerminal(input: { isTTY?: boolean }, output: { isTTY?: boolean }): boolean {
  return input.isTTY === true && output.isTTY === true;
}
