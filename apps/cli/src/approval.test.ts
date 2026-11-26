import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface, type Interface } from "node:readline/promises";
import { afterEach, expect, test } from "bun:test";
import type { SessionId, ToolCallId, TurnId } from "@chili/protocol";
import type { HumanApprovalOutcome, HumanApprovalRequest, PendingHumanApproval } from "@chili/tools";
import {
  attachCliApprovalPrompter,
  cliApprovalChoices,
  formatCliApprovalCard,
  isInteractiveCliTerminal,
  parseCliApprovalChoice,
  type CliApprovalPrompter,
} from "./approval.js";
import { createCliHarness, type CliHarness } from "./harness.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function pending(overrides: Partial<PendingHumanApproval> = {}): PendingHumanApproval {
  return {
    approvalId: "approval_1",
    rootSessionId: "session_root" as SessionId,
    rootTurnId: "turn_1" as TurnId,
    actorSessionId: "session_root" as SessionId,
    callId: "call_1" as ToolCallId,
    toolName: "bash",
    action: "curl -sf http://localhost:3000/health",
    cwd: "/repo",
    background: false,
    justification: "集成测试需要连接本机已启动的测试服务",
    grants: [{ kind: "loopback", label: "可连接 localhost:3000/tcp" }],
    options: ["allow_once", "allow_session", "deny", "deny_with_feedback"],
    planDigest: "plan_1",
    revision: 1,
    createdAt: 1,
    ...overrides,
  };
}

test("the card shows root, actor, exact action, cwd, foreground/background, purpose, grants, validity and buttons", () => {
  const card = formatCliApprovalCard(pending());
  for (const fact of [
    "根会话：session_root", "发起者：根 Agent", "动作（bash）：", "  curl -sf http://localhost:3000/health", "目录：/repo",
    "运行方式：前台", "目的：集成测试需要连接本机已启动的测试服务", "  - 可连接 localhost:3000/tcp", "有效期：仅本次：这次调用及其子进程；选「本会话…」：本会话内完全相同的命令和权限不再询问",
    "[1] 仅本次  [2] 本会话内同一命令、同一权限不再询问  [3] 拒绝  [4] 拒绝并说明怎么改",
  ]) expect(card).toContain(fact);

  const child = formatCliApprovalCard(pending({
    actorSessionId: "session_child" as SessionId, actorLabel: "tester (/root/tester)", background: true,
    action: "printf '\u001b[2J'\nrm -f out\u202e.txt", grants: [{ kind: "internet", label: "公网出站（经受管出口）" }],
    options: ["allow_once", "deny"],
  }));
  expect(child).toContain("发起者：子 Agent tester (/root/tester)（会话 session_child）");
  expect(child).toContain("运行方式：后台进程");
  expect(child).toContain("有效期：仅本次：这个后台进程树，进程结束即失效");
  expect(child).toContain("注意：公网授权允许该命令及其子进程访问任意公网地址，域名仅作说明。");
  expect(child).toContain("  printf '\\x1b[2J'\n  rm -f out\\u{202e}.txt");
  expect(child).not.toContain("\u001b");
  expect(child).toContain("[1] 仅本次  [2] 拒绝");
  expect(child).not.toContain("本会话内同一命令");
});

test("choices accept number keys and keywords but never an action that was not offered", () => {
  const approval = pending({ options: ["allow_once", "deny", "deny_with_feedback"] });
  expect(cliApprovalChoices(approval)).toEqual([
    { key: "1", action: "allow_once" }, { key: "2", action: "deny" }, { key: "3", action: "deny_with_feedback" },
  ]);
  expect(parseCliApprovalChoice("3", approval)).toBe("deny_with_feedback");
  expect(parseCliApprovalChoice(" Y ", approval)).toBe("allow_once");
  expect(parseCliApprovalChoice("s", approval)).toBeUndefined();
  expect(parseCliApprovalChoice("4", approval)).toBeUndefined();
  expect(parseCliApprovalChoice("", approval)).toBeUndefined();
});

test("only a terminal on both ends counts as an interactive client", () => {
  expect(isInteractiveCliTerminal({ isTTY: true }, { isTTY: true })).toBe(true);
  expect(isInteractiveCliTerminal({ isTTY: false }, { isTTY: true })).toBe(false);
  expect(isInteractiveCliTerminal({}, { isTTY: true })).toBe(false);
});

interface Terminal {
  harness: CliHarness;
  sessionId: SessionId;
  prompter: CliApprovalPrompter;
  type(line: string): void;
  output(): string;
  waitForOutput(text: string, from?: number): Promise<number>;
  request(overrides?: Partial<HumanApprovalRequest>, signal?: AbortSignal): Promise<HumanApprovalOutcome | unknown>;
}

async function terminal(): Promise<Terminal> {
  const dir = await mkdtemp(join(tmpdir(), "chili-cli-approval-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, "workspace");
  await mkdir(cwd);
  const harness = await createCliHarness({ cwd, chiliHome: join(dir, "profile"), model: "fake", quiet: true, mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false });
  cleanup.push(() => harness.close());
  const { sessionId } = await harness.service.createSession();
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk) => { written += String(chunk); });
  const rl: Interface = createInterface({ input, output, terminal: false });
  cleanup.push(() => rl.close());
  const prompter = attachCliApprovalPrompter({
    approvals: harness.approvals, rootSessionId: sessionId, readline: rl, write: (text) => { output.write(text); },
  });
  cleanup.push(() => prompter.close());
  let counter = 0;
  return {
    harness, sessionId, prompter,
    type: (line) => { input.write(`${line}\n`); },
    output: () => written,
    async waitForOutput(text, from = 0) {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const index = written.indexOf(text, from);
        if (index >= 0) return index + text.length;
        if (Date.now() > deadline) throw new Error(`terminal never showed ${JSON.stringify(text)}; got:\n${written}`);
        await Bun.sleep(5);
      }
    },
    request(overrides = {}, signal = new AbortController().signal) {
      counter += 1;
      return harness.approvals.request({
        approvalId: `approval_cli_${counter}`, rootSessionId: sessionId, rootTurnId: "turn_cli" as TurnId, actorSessionId: sessionId,
        callId: `call_cli_${counter}` as ToolCallId, toolName: "bash", action: "nc -z localhost 3000", cwd,
        background: false, justification: "probe the dev server", grants: [{ kind: "loopback", label: "可连接 localhost:3000/tcp" }],
        options: ["allow_once", "allow_session", "deny", "deny_with_feedback"], planDigest: `plan_${counter}`, ...overrides,
      }, signal).then((value) => value, (error: unknown) => error);
    },
  };
}

for (const [keys, expected] of [
  [["1"], { action: "allow_once" }],
  [["2"], { action: "allow_session" }],
  [["3"], { action: "deny" }],
  [["4", "", "  先用 bun run dev 启动服务  "], { action: "deny_with_feedback", feedback: "先用 bun run dev 启动服务" }],
] as const) {
  test(`typing ${keys.join(" then ")} at the card decides ${expected.action} through the host queue`, async () => {
    const t = await terminal();
    const outcome = t.request();
    let at = await t.waitForOutput("选择 > ");
    expect(t.output()).toContain("动作（bash）：\n  nc -z localhost 3000");
    for (const [index, key] of keys.entries()) {
      t.type(key);
      if (expected.action === "deny_with_feedback" && index === 0) at = await t.waitForOutput("说明怎么改 > ", at);
      if (expected.action === "deny_with_feedback" && index === 1) at = await t.waitForOutput("说明不能为空。", at);
    }
    expect(await outcome).toEqual({ status: "decided", decision: expected });
    await t.waitForOutput("[approval] 已", at);
    const resolved = await t.harness.events.events({ sessionId: t.sessionId, type: "approval.resolved" });
    expect(resolved.map((event) => event.payload)).toEqual([expect.objectContaining({ decision: expected.action, revision: 1 })]);
  });
}

test("a card preempts a waiting REPL prompt; answers go to the card first, then the prompt is asked again", async () => {
  const t = await terminal();
  const shutdown = new AbortController();
  const repl = t.prompter.question("chili> ", shutdown.signal);
  await t.waitForOutput("chili> ");
  const outcome = t.request();
  const at = await t.waitForOutput("选择 > ");
  t.type("1");
  expect(await outcome).toEqual({ status: "decided", decision: { action: "allow_once" } });
  await t.waitForOutput("chili> ", at);
  t.type("next prompt");
  expect(await repl).toBe("next prompt");
});

test("cancellation closes the card on screen and returns the terminal to the REPL", async () => {
  const t = await terminal();
  const cancel = new AbortController();
  const outcome = t.request({}, cancel.signal);
  await t.waitForOutput("选择 > ");
  cancel.abort(new Error("turn interrupted"));
  expect(await outcome).toMatchObject({ message: "turn interrupted" });
  const at = await t.waitForOutput("[approval] 审批已关闭：调用已取消");
  await t.prompter.idle();
  const repl = t.prompter.question("chili> ", new AbortController().signal);
  await t.waitForOutput("chili> ", at);
  t.type("still here");
  expect(await repl).toBe("still here");
  expect((await t.harness.events.events({ sessionId: t.sessionId, type: "approval.resolved" })).map((event) => event.payload))
    .toEqual([expect.objectContaining({ closure: "cancelled" })]);
});

test("cards queue one at a time and a detached CLI leaves the next request unavailable", async () => {
  const t = await terminal();
  const first = t.request();
  const second = t.request({ action: "nc -z localhost 3001" });
  let at = await t.waitForOutput("选择 > ");
  t.type("3");
  expect(await first).toEqual({ status: "decided", decision: { action: "deny" } });
  at = await t.waitForOutput("  nc -z localhost 3001", at);
  t.type("1");
  expect(await second).toEqual({ status: "decided", decision: { action: "allow_once" } });
  t.prompter.close();
  expect(await t.request()).toMatchObject({ status: "unavailable", reason: "需要人工审批，当前没有可交互的客户端" });
});
