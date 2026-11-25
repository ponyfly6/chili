import { expect, test } from "bun:test";
import type { ApprovalCard, ChiliEvent } from "@chili/protocol";
import { mcpApprovalCard } from "@chili/mcp";
import type { RuntimePendingApprovalRequest } from "@chili/sdk";
import type { DesktopApprovalDecision, DesktopApprovalResolveResult, RuntimeSnapshot } from "../shared/contracts.js";
import {
  INTERNET_GRANT_WARNING,
  INTERNET_PROXY_LIMIT,
  MCP_PROMPT_SCOPE_NOTICE,
  approvalInternetWarning,
  approvalActionText,
  approvalActor,
  approvalButtons,
  approvalIdempotencyKey,
  approvalValidity,
  createApprovalSubmitter,
  decidableApprovals,
  isMcpPromptMode,
  settledApprovalNotice,
} from "./approval-card-model.js";
import { appendRuntimeEvent, presentSession, runtimeEventRelated } from "./view-model.js";

const bashCard: ApprovalCard = {
  rootSessionId: "root" as never, rootTurnId: "turn_1" as never, actorSessionId: "root" as never,
  toolName: "bash", action: "printf ok > /outside/file", cwd: "/repo", background: false,
  justification: "Write the release note outside the workspace", grants: [{ kind: "write", label: "允许写入文件 /outside/file" }],
  options: ["allow_once", "allow_session", "deny", "deny_with_feedback"], planDigest: "plan_1",
};

function row(id: string, card: ApprovalCard, createdAt = 1, revision = 1): RuntimePendingApprovalRequest {
  return { id, sessionId: card.actorSessionId, permission: card.toolName, patterns: [], createdAt, revision,
    rootSessionId: card.rootSessionId, actorSessionId: card.actorSessionId, card };
}

test("only cards of this root with a CAS revision are decidable, oldest first, including sub-agent requests", () => {
  const child = { ...bashCard, actorSessionId: "child" as never, actorLabel: "reviewer · /root/reviewer" };
  const rows: RuntimePendingApprovalRequest[] = [
    row("late", bashCard, 9),
    row("child", child, 3),
    { id: "legacy", sessionId: "root" as never, permission: "bash", patterns: ["x"], createdAt: 1 },
    row("other_root", { ...bashCard, rootSessionId: "other" as never, actorSessionId: "other" as never }, 2),
  ];
  expect(decidableApprovals(rows, "root").map((approval) => approval.id)).toEqual(["child", "late"]);
  expect(approvalActor(child)).toEqual({ subAgent: true, label: "子 Agent reviewer · /root/reviewer", session: "child" });
  expect(approvalActor(bashCard)).toEqual({ subAgent: false, label: "根 Agent" });
});

test("shell cards offer the four CLI/TUI buttons and explain the scope of each", () => {
  expect(approvalButtons(bashCard).map((button) => [button.action, button.label, button.tone])).toEqual([
    ["allow_once", "仅本次", "primary"],
    ["allow_session", "本会话内同一命令、同一权限不再询问", "secondary"],
    ["deny", "拒绝", "danger"],
    ["deny_with_feedback", "拒绝并说明怎么改", "danger"],
  ]);
  expect(approvalValidity(bashCard)).toBe("仅限这次调用及其子进程；选择「本会话内同一命令、同一权限不再询问」时，本会话内同一命令、同一权限不再询问");
  expect(approvalValidity({ ...bashCard, background: true, options: ["allow_once", "deny"] })).toBe("仅限这个后台进程树，进程结束即失效");
});

test("MCP cards use 允许 / 本会话允许 / 总是允许 and flag policy changes in prompt mode", () => {
  const auto = { ...bashCard, toolName: "mcp__docs__write", action: "docs.write {\"path\":\"a\"}", options: [...mcpApprovalCard.options], grants: [] };
  expect(approvalButtons(auto).slice(0, 3).map((button) => [button.label, button.note])).toEqual([
    ["允许", undefined], ["本会话允许", undefined], ["总是允许", "写入用户配置"],
  ]);
  // The host appends its notice to the action; the card shows it as a policy warning instead.
  expect(MCP_PROMPT_SCOPE_NOTICE).toBe(mcpApprovalCard.promptScopeNotice);
  const prompt = { ...auto, action: `${auto.action}\n${mcpApprovalCard.promptScopeNotice}` };
  expect(isMcpPromptMode(prompt)).toBe(true);
  expect(approvalActionText(prompt).full).toBe(auto.action);
  expect(approvalButtons(prompt).filter((button) => button.note === "这会修改此工具的策略").map((button) => button.action))
    .toEqual(["allow_session", "allow_always"]);
  // allow_always never appears on a shell card.
  expect(approvalButtons(bashCard).some((button) => button.action === "allow_always")).toBe(false);
});

test("exact actions escape terminal controls and bidi overrides, and long ones collapse to a preview", () => {
  const sneaky = { ...bashCard, action: "echo safe\u001b[2K\r\u202erm -rf ~\u202c" };
  const text = approvalActionText(sneaky);
  expect(text.full).toBe("echo safe\\x1b[2K\\x0d\\u{202e}rm -rf ~\\u{202c}");
  expect(text.full).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e]/u);
  const long = approvalActionText({ ...bashCard, action: Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n") });
  expect(long.long).toBe(true);
  expect(long.preview.split("\n")).toHaveLength(8);
  expect(long.full.split("\n")).toHaveLength(20);
});

test("a settled card says who decided it or why it closed", () => {
  expect(settledApprovalNotice({ card: bashCard, ownDecision: "allow_once" })).toEqual({ kind: "own", text: "已批准：仅本次" });
  expect(settledApprovalNotice({ card: bashCard, record: { status: "resolved", decision: "allow_session" } }))
    .toEqual({ kind: "other", text: "已由其他客户端处理：本会话内同一命令、同一权限不再询问" });
  expect(settledApprovalNotice({ card: bashCard, record: { status: "resolved", decision: "deny", closure: "host_closed" } }))
    .toEqual({ kind: "closed", text: "审批已关闭：Host 已关闭" });
  expect(settledApprovalNotice({ card: bashCard, record: { status: "resolved", decision: "deny", closure: "session_closed" } }).text)
    .toBe("审批已关闭：会话已关闭");
  expect(settledApprovalNotice({ card: bashCard, conflict: "该审批已被处理或已关闭" }).text).toBe("未生效：该审批已被处理或已关闭");
  expect(settledApprovalNotice({ card: bashCard }).text).toBe("审批已关闭");
});

test("a card submits once: double clicks are ignored, failures unlock a retry with the same key", async () => {
  const sent: DesktopApprovalDecision[] = [];
  let release: ((result: DesktopApprovalResolveResult) => void) | undefined;
  let fail = true;
  const submitter = createApprovalSubmitter({ id: "approval_1", revision: 2, rootSessionId: "root" }, (decision) => {
    sent.push(decision);
    if (fail) { fail = false; return Promise.reject(new Error("sidecar restarting")); }
    return new Promise((resolve) => { release = resolve; });
  });
  expect(await submitter.decide("allow_once")).toEqual({ status: "failed", message: "sidecar restarting" });
  const first = submitter.decide("allow_once");
  const second = submitter.decide("deny");
  expect(await second).toEqual({ status: "ignored" });
  release?.({ status: "resolved", decision: "allow_once" });
  expect(await first).toEqual({ status: "submitted", result: { status: "resolved", decision: "allow_once" } });
  expect(await submitter.decide("allow_once")).toEqual({ status: "ignored" });
  expect(sent.map((decision) => decision.idempotencyKey)).toEqual([approvalIdempotencyKey({ id: "approval_1", revision: 2 }, "allow_once"), approvalIdempotencyKey({ id: "approval_1", revision: 2 }, "allow_once")]);
  expect(sent[0]).toMatchObject({ rootSessionId: "root", approvalId: "approval_1", revision: 2, action: "allow_once" });
});

test("deny with feedback needs an explanation before anything is sent", async () => {
  const sent: DesktopApprovalDecision[] = [];
  const submitter = createApprovalSubmitter({ id: "approval_1", revision: 1, rootSessionId: "root" }, async (decision) => {
    sent.push(decision);
    return { status: "resolved", decision: decision.action };
  });
  expect((await submitter.decide("deny_with_feedback", "   ")).status).toBe("failed");
  expect(sent).toEqual([]);
  await submitter.decide("deny_with_feedback", "  只写工作区里的文件  ");
  expect(sent).toMatchObject([{ action: "deny_with_feedback", feedback: "只写工作区里的文件" }]);
});

test("live sub-agent cards reach the root snapshot and leave it when resolved", () => {
  const card = { ...bashCard, actorSessionId: "child_unlisted" as never, grants: [{ kind: "internet" as const, label: "允许访问公网" }] };
  const snapshot: RuntimeSnapshot = { sessionId: "root", events: [], agents: [], pendingApprovals: [], pendingInputs: [] };
  const requested = { id: "e1", type: "approval.requested", sessionId: "child_unlisted", time: 5,
    payload: { approvalId: "approval_child", callId: "call_child", permission: "bash", patterns: [], revision: 1, card } } as unknown as ChiliEvent;
  expect(runtimeEventRelated(snapshot, requested)).toBe(true);
  const waiting = appendRuntimeEvent(snapshot, requested);
  const [approval] = decidableApprovals(waiting.pendingApprovals, "root");
  expect(approval).toMatchObject({ id: "approval_child", revision: 1, card: { actorSessionId: "child_unlisted" } });
  expect(presentSession(waiting).pendingApprovals[0]).toMatchObject({ revision: 1, rootSessionId: "root", actorSessionId: "child_unlisted" });
  const resolved = { id: "e2", type: "approval.resolved", sessionId: "child_unlisted", time: 6,
    payload: { approvalId: "approval_child", decision: "allow_once", revision: 1 } } as unknown as ChiliEvent;
  expect(runtimeEventRelated(waiting, resolved)).toBe(true);
  expect(decidableApprovals(appendRuntimeEvent(waiting, resolved).pendingApprovals, "root")).toEqual([]);
  expect(INTERNET_GRANT_WARNING).toContain("可访问任意公网地址");
});

test("a public internet grant always carries the design §5 warning, without repeating the host's own label", () => {
  const bare = { ...bashCard, grants: [{ kind: "internet" as const, label: "允许访问公网" }] };
  expect(approvalInternetWarning(bare)).toEqual([INTERNET_GRANT_WARNING, INTERNET_PROXY_LIMIT]);
  const labelled = { ...bashCard, grants: [{ kind: "internet" as const, label: "此命令及其子进程可访问任意公网地址（经 Chili 代理，包含依赖脚本）。" }] };
  expect(approvalInternetWarning(labelled)).toEqual([INTERNET_PROXY_LIMIT]);
  expect(approvalInternetWarning(bashCard)).toBeUndefined();
});
