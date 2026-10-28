import { expect, test } from "bun:test";
import type { ChatSessionView, ChatTranscriptItem } from "@chili/sdk";
import type { MessageId, PartId, ToolCallId, TurnId } from "@chili/protocol";
import { activityStatusLabel, formatActivityElapsed, thinkingSubject } from "./ActivityStatus.js";

function thought(text: string): ChatTranscriptItem {
  return { kind: "message", id: "thought" as MessageId, role: "assistant", createdAt: 1,
    parts: [{ type: "reasoning", id: "thinking" as PartId, text }] };
}

function chat(items: ChatTranscriptItem[] = []): ChatSessionView {
  return { items, status: "running", pendingApprovals: [], activeTools: [], generatedAt: "now" };
}

test("activity takes the latest complete heading without displaying reasoning paragraphs", () => {
  expect(thinkingSubject("**Inspecting files**\nPrivate details.\n\n**Checking tests**\nMore private details.")).toBe("Checking tests");
  expect(thinkingSubject("**Inspecting files**\n**Incomplete")).toBe("Inspecting files");
  expect(thinkingSubject("I should inspect some files and then run tests.")).toBeUndefined();
  expect(thinkingSubject("## 检查测试\n详细分析")).toBe("检查测试");
  expect(activityStatusLabel(chat([thought("Private details only")]))).toBe("Thinking…");
  expect(activityStatusLabel(chat([thought("**Inspecting files**\nPrivate details")]))).toBe("Inspecting files");
});

test("operational states and tools take precedence over thinking", () => {
  const view = chat([thought("**Inspecting files**")]);
  view.activeTools = [{ id: "tool" as ToolCallId, kind: "tool", toolName: "read", status: "running",
    displayStatus: "running", waitingForApproval: false, updatedAt: 2, inputSummary: { title: "read", path: "/repo/file.ts" } }];
  expect(activityStatusLabel(view)).toContain("file.ts");
  view.retry = { turnId: "turn" as TurnId, attempt: 2, delayMs: 1500, scheduledAt: 1, reason: "unsafe provider response" };
  expect(activityStatusLabel(view)).toBe("Retrying request · attempt 2 · 2s delay");
  expect(activityStatusLabel({ ...view, status: "waiting_for_approval" })).toBe("Waiting for approval");
  expect(activityStatusLabel({ ...view, status: "cancelling" })).toBe("Stopping…");
  expect(activityStatusLabel({ ...view, status: "idle" })).toBe("");
  expect(activityStatusLabel({ ...view, status: "failed" })).toBe("Failed");
});

test("a new prompt does not reuse a previous turn's thinking title", () => {
  const view = chat([thought("**Old task**"), { kind: "message", id: "user" as MessageId, role: "user", createdAt: 2,
    parts: [{ type: "text", id: "prompt" as PartId, text: "New task" }] }]);
  expect(activityStatusLabel(view)).toBe("Thinking…");
});

test("elapsed time is compact and clamps clock skew", () => {
  expect(formatActivityElapsed(-1000)).toBe("0s");
  expect(formatActivityElapsed(18000)).toBe("18s");
  expect(formatActivityElapsed(62000)).toBe("1m 2s");
});
