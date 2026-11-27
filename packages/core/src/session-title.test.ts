import { expect, test } from "bun:test";
import type { MessageId, PartId, SessionId, TurnId } from "@chili/protocol";
import { SqliteEventStore } from "@chili/store";
import { RuntimeService } from "./runtime-service.js";
import type { AgentRunner, RunTurnInput, RunTurnResult } from "./runner.js";
import type { ModelRouter } from "./runtime.js";
import {
  AUTO_TITLE_MAX_CHARS,
  AUTO_TITLE_PROMPT_MAX_BYTES,
  buildSessionTitlePrompt,
  fallbackSessionTitle,
  generateSessionTitle,
  isAutoReplaceableTitle,
  parseGeneratedSessionTitle,
} from "./session-title.js";

test("session title prompt stays bounded in UTF-8 bytes without splitting characters", () => {
  const prompt = buildSessionTitlePrompt("请帮我重构整个插件加载系统的权限校验逻辑".repeat(60));
  expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(AUTO_TITLE_PROMPT_MAX_BYTES);
  expect(prompt).not.toContain("\uFFFD");
});

test("parseGeneratedSessionTitle extracts JSON title, normalizes quotes/punctuation, and rejects plain echoes", () => {
  expect(parseGeneratedSessionTitle('{"title":"修复桌面端分页抖动。"}')).toBe("修复桌面端分页抖动");
  expect(parseGeneratedSessionTitle('```json\n{"title": "  “Refactor plugin loader”  "}\n```')).toBe("Refactor plugin loader");
  expect(parseGeneratedSessionTitle("Echo: Generate a concise title")).toBeUndefined();
  expect(parseGeneratedSessionTitle('{"title":"   "}')).toBeUndefined();
  expect(Array.from(parseGeneratedSessionTitle(`{"title":"${"中".repeat(60)}"}`)!)).toHaveLength(AUTO_TITLE_MAX_CHARS);
});

test("isAutoReplaceableTitle allows default/fallback titles and preserves custom names", () => {
  expect(isAutoReplaceableTitle(undefined, "/repo/chili", "帮我排查登录问题")).toBe(true);
  expect(isAutoReplaceableTitle("新会话", "/repo/chili", "帮我排查登录问题")).toBe(true);
  expect(isAutoReplaceableTitle("chili", "/repo/chili", "帮我排查登录问题")).toBe(true);
  expect(isAutoReplaceableTitle("帮我排查登录问题", "/repo/chili", "帮我排查登录问题\n补充细节")).toBe(true);
  expect(isAutoReplaceableTitle(fallbackSessionTitle("## 修复登录"), "/repo/chili", "## 修复登录")).toBe(true);
  expect(isAutoReplaceableTitle("Slow task", "/repo/chili", "帮我排查登录问题")).toBe(false);
});

test("generateSessionTitle streams a tool-free title request and degrades silently on failure", async () => {
  let receivedPurpose: string | undefined;
  let receivedTools = -1;
  const router: ModelRouter = {
    async *stream(input) {
      receivedPurpose = input.purpose;
      receivedTools = input.tools.length;
      yield { type: "text_delta", text: '{"title": "排查侧边栏转圈问题"}' };
      yield { type: "finish", reason: "stop" };
    },
  };
  expect(await generateSessionTitle({
    model: router,
    sessionId: "session_1" as SessionId,
    prompt: "为什么桌面端任务已经完成了侧边栏还在转圈？",
  })).toBe("排查侧边栏转圈问题");
  expect(receivedPurpose).toBe("title");
  expect(receivedTools).toBe(0);

  const failing: ModelRouter = {
    async *stream() {
      throw new Error("provider unavailable");
    },
  };
  expect(await generateSessionTitle({
    model: failing,
    sessionId: "session_1" as SessionId,
    prompt: "hello",
  })).toBeUndefined();
});

test("RuntimeService asynchronously refines default titles on first prompt and lets manual renames win", async () => {
  const store = new SqliteEventStore(":memory:");
  try {
    let resolveSecond!: (value: string | undefined) => void;
    let calls = 0;
    const runner: AgentRunner = {
      async createSession(input) {
        const sessionId = input.sessionId ?? (`session_${calls}` as SessionId);
        await store.append({
          id: `created_${sessionId}`,
          type: "session.created",
          sessionId,
          time: 1 as never,
          payload: { sessionId, cwd: input.cwd },
        });
        return sessionId;
      },
      async appendUserMessage(input) {
        await store.append({
          id: `m_${input.turnId}`,
          type: "message.created",
          sessionId: input.sessionId,
          time: 2 as never,
          payload: { messageId: `msg_${input.turnId}` as MessageId, role: "user", ...(input.turnId ? { turnId: input.turnId } : {}) },
        });
        await store.append({
          id: `p_${input.turnId}`,
          type: "message.part_added",
          sessionId: input.sessionId,
          time: 2 as never,
          payload: {
            messageId: `msg_${input.turnId}` as MessageId,
            part: {
              id: `part_${input.turnId}` as PartId,
              messageId: `msg_${input.turnId}` as MessageId,
              sessionId: input.sessionId,
              type: "text",
              text: input.text,
            },
          },
        });
        return `msg_${input.turnId}` as MessageId;
      },
      async runTurn(input: RunTurnInput): Promise<RunTurnResult> {
        return {
          turnId: (input.turnId ?? "turn_1") as TurnId,
          assistantMessageId: `assistant_${input.turnId ?? "turn_1"}` as MessageId,
          status: "completed",
          finishReason: "stop",
        };
      },
    };

    const service = new RuntimeService({
      store,
      runtime: runner,
      cwd: "/repo/chili",
      generateSessionTitle: async ({ signal }) => {
        calls += 1;
        if (calls === 1) return "分析插件加载流程";
        return await new Promise<string | undefined>((resolve) => {
          resolveSecond = resolve;
          signal.addEventListener("abort", () => resolve(undefined), { once: true });
        });
      },
    });

    // 1) Automatic background rename on first prompt when title is unset/default.
    const first = await service.createSession();
    await service.submitPrompt({ sessionId: first.sessionId, text: "帮我详细梳理一下这个项目的插件加载和注册流程" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await store.sessions()).find((session) => session.id === first.sessionId)?.title).toBe("分析插件加载流程");

    // 2) Manual rename cancels in-flight generation and is never overwritten.
    const second = await service.createSession();
    await service.submitPrompt({ sessionId: second.sessionId, text: "帮我看看测试为什么慢" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await service.renameSession(second.sessionId, "手动命名优先");
    resolveSecond("异步标题不应覆盖");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await store.sessions()).find((session) => session.id === second.sessionId)?.title).toBe("手动命名优先");
  } finally {
    store.close();
  }
});
