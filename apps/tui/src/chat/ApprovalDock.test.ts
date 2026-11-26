import { expect, test } from "bun:test";
import type { ApprovalCard, ApprovalId, SessionId, TurnId } from "@chili/protocol";
import type { ChatApprovalRow } from "@chili/sdk";
import { chiliDarkTheme } from "../theme/index.js";
import {
  approvalDockActionForKey,
  approvalDockButtons,
  approvalDockHeight,
  approvalDockLines,
  decidableApprovals,
} from "./ApprovalDock.js";

const card: ApprovalCard = {
  rootSessionId: "session_root" as SessionId,
  rootTurnId: "turn_1" as TurnId,
  actorSessionId: "session_root" as SessionId,
  toolName: "bash",
  action: "curl -sf http://localhost:3000/health",
  cwd: "/repo",
  background: false,
  justification: "集成测试需要本机服务",
  grants: [{ kind: "loopback", label: "可连接 localhost:3000/tcp" }],
  options: ["allow_once", "allow_session", "deny", "deny_with_feedback"],
  planDigest: "plan_1",
};

function row(overrides: Partial<ApprovalCard> = {}, extra: { [K in keyof ChatApprovalRow]?: ChatApprovalRow[K] | undefined } = {}): ChatApprovalRow {
  const rowCard = { ...card, ...overrides };
  return {
    id: "approval_1" as ApprovalId, kind: "approval", permission: "bash", patterns: [], status: "pending", createdAt: 1,
    revision: 1, card: rowCard, rootSessionId: rowCard.rootSessionId, actorSessionId: rowCard.actorSessionId,
    inputSummary: { title: "bash" }, ...extra,
  } as ChatApprovalRow;
}

const texts = (rows: ChatApprovalRow[], width = 100, ...rest: [Parameters<typeof approvalDockLines>[3]?, boolean?]) =>
  approvalDockLines(rows, width, chiliDarkTheme, ...rest).map((line) => line.text);

test("the dock shows every fact of the card and the four buttons", () => {
  const lines = texts([row()]);
  expect(lines).toEqual([
    "需要批准：bash",
    "根会话：session_root",
    "发起者：根 Agent",
    "> curl -sf http://localhost:3000/health",
    "目录：/repo",
    "运行方式：前台",
    "目的：集成测试需要本机服务",
    "新增权限：可连接 localhost:3000/tcp",
    "有效期：仅本次：这次调用及其子进程；选「本会话…」：本会话内完全相同的命令和权限不再询问",
    "1 仅本次 · 2 本会话内同一命令、同一权限不再询问 · 3 拒绝 · 4 拒绝并说明怎么改",
  ]);
});

test("sub-agent, background, internet and escaped control text are labelled", () => {
  const lines = texts([row({
    actorSessionId: "session_child" as SessionId, actorLabel: "tester (/root/tester)", background: true,
    action: "printf '\u001b[2J'", grants: [{ kind: "internet", label: "公网出站" }],
  }), row({}, { id: "approval_2" as ApprovalId })]);
  expect(lines[0]).toBe("需要批准：bash（子 Agent tester (/root/tester)）  (+1)");
  expect(lines).toContain("发起者：子 Agent tester (/root/tester)（会话 session_child）");
  expect(lines).toContain("> printf '\\x1b[2J'");
  expect(lines).toContain("运行方式：后台进程");
  expect(lines.some((line) => line.startsWith("有效期：仅本次：这个后台进程树，进程结束即失效"))).toBe(true);
  expect(lines.some((line) => line.startsWith("注意：公网授权允许该命令及其子进程访问任意公网地址"))).toBe(true);
});

test("historical approvals without a card are never decidable", () => {
  expect(decidableApprovals([row({}, { card: undefined }), row({}, { revision: undefined })])).toEqual([]);
  expect(approvalDockHeight([row({}, { card: undefined })], 80, chiliDarkTheme)).toBe(0);
});

test("keys map to offered actions only", () => {
  const limited = row({ options: ["allow_once", "deny"] });
  expect(approvalDockButtons(limited).map((button) => `${button.key}:${button.action}`)).toEqual(["1:allow_once", "2:deny"]);
  expect(approvalDockActionForKey(limited, { name: "2", sequence: "2" })).toBe("deny");
  expect(approvalDockActionForKey(limited, { name: "x", sequence: "x" })).toBe("deny");
  expect(approvalDockActionForKey(limited, { name: "s", sequence: "s" })).toBeUndefined();
  expect(approvalDockActionForKey(limited, { name: "4", sequence: "4" })).toBeUndefined();
  expect(approvalDockActionForKey(row(), { name: "4", sequence: "4" })).toBe("deny_with_feedback");
  expect(approvalDockActionForKey(row(), { name: "f", sequence: "f" })).toBe("deny_with_feedback");
});

test("feedback editing replaces the buttons, and a blocked terminal only offers denial", () => {
  const editing = texts([row()], 100, { approvalId: "approval_1" as ApprovalId, value: "use 4000", submitting: false });
  expect(editing.slice(-2)).toEqual(["说明怎么改：use 4000▏", "Enter 提交 · Esc 返回"]);
  const blocked = texts([row()], 100, undefined, true);
  expect(blocked).toEqual([
    "需要批准：bash",
    "终端太小，无法显示完整动作。放大终端后再批准；拒绝仍可用。",
    "3 拒绝 · 4 拒绝并说明怎么改",
  ]);
});

test("long actions wrap instead of being cut", () => {
  const action = `curl ${"x".repeat(150)}`;
  const lines = texts([row({ action })], 60);
  const actionLines = lines.filter((line) => line.startsWith("> ") || /^ {2}x+$/u.test(line));
  expect(actionLines.join("").replaceAll(" ", "").includes("x".repeat(150))).toBe(true);
});
