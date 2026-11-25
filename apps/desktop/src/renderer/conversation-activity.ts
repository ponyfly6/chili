import type { RuntimeInputQueue, RuntimeSessionStatus } from "@chili/protocol";

export type ConversationActivityKind = "running" | "reviewing" | "approval" | "question" | "stopping" | "paused" | "idle";

export interface ConversationActivity {
  kind: ConversationActivityKind;
  label: string;
  hint: string;
  queueInput: boolean;
  canStop: boolean;
}

export function conversationActivity(input: {
  status: RuntimeSessionStatus | "unknown" | undefined;
  paused: boolean;
  pendingQuestions: number;
  /** Human approval cards waiting in this conversation (request-approval mode). */
  pendingApprovals?: number;
  readOnly: boolean;
}): ConversationActivity {
  const { status, paused, pendingQuestions, readOnly } = input;
  if (readOnly) return { kind: "idle", label: "", hint: "此会话已归档，可以查看已有成果。", queueInput: false, canStop: false };
  if (status === "cancelling") return { kind: "stopping", label: "正在停止…", hint: "消息会保留。", queueInput: true, canStop: false };
  if (paused && status !== "running" && status !== "waiting_for_approval") {
    return { kind: "paused", label: "已暂停", hint: "发送新消息即可继续。", queueInput: true, canStop: false };
  }
  if ((input.pendingApprovals ?? 0) > 0) return { kind: "approval", label: "等待你的批准", hint: "这个操作超出了沙箱范围，请在上方的审批卡片中选择。", queueInput: true, canStop: true };
  if (pendingQuestions > 0) return { kind: "question", label: "等你补充信息", hint: "可以先回答上面的问题，也可以停止当前处理。", queueInput: true, canStop: true };
  if (status === "waiting_for_approval") return { kind: "reviewing", label: "正在审查操作", hint: "Chili 正在根据你的权限设置检查这次操作。", queueInput: true, canStop: true };
  // Sending and line breaks behave as people expect; only states that need attention carry a hint.
  if (status === "running") return { kind: "running", label: "处理中", hint: "", queueInput: true, canStop: true };
  return { kind: "idle", label: "", hint: "", queueInput: false, canStop: false };
}

export function pendingConversationInputs(queue: RuntimeInputQueue | undefined) {
  return (queue?.items ?? []).filter((input) => input.state === "pending")
    .sort((left, right) => left.sequence - right.sequence);
}
