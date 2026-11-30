import { expect, test } from "bun:test";
import type { ConversationOutline, HistoryMessage } from "@chili/protocol";
import { currentTurnIndex, mergeRailTurns, railLayout, railTurnsFromTasks, tickLength, tickY, turnAt } from "./conversation-rail-model.js";
import { conversationTasks } from "./conversation-timeline-model.js";

const message = (id: string, role: HistoryMessage["role"], text: string, createdAt: number, workId?: string): HistoryMessage =>
  ({ id, sessionId: "s", role, createdAt, ...(workId ? { workId } : {}), parts: [{ id: `${id}_p`, type: "text", text, hasMore: false }] });

test("turns come from each request and its latest reply, as plain previews", () => {
  const tasks = conversationTasks([
    message("u1", "user", "## 那你刚才说的 **harness** 是什么？", 1), message("a1", "assistant", "先看结构", 2), message("a2", "assistant", "是同一套 `agent harness`。", 3),
    message("u2", "user", "继续", 4),
  ]);
  expect(railTurnsFromTasks(tasks)).toEqual([
    { id: "u1", messageId: "u1", createdAt: 1, prompt: "那你刚才说的 harness 是什么？", reply: "是同一套 agent harness。" },
    { id: "u2", messageId: "u2", createdAt: 4, prompt: "继续" },
  ]);
});

test("the outline supplies unloaded turns; loaded turns add the newest request and live replies", () => {
  const outline: ConversationOutline = { sessionId: "s", turns: [
    { id: "t0", messageId: "u0", createdAt: 0, prompt: "很早的问题", reply: "很早的回答" },
    { id: "u1", messageId: "u1", createdAt: 1, prompt: "第二个问题" },
  ] };
  const merged = mergeRailTurns(outline, [
    { id: "u1", messageId: "u1", createdAt: 1, prompt: "第二个问题", reply: "正在写的回答" },
    { id: "u2", messageId: "u2", createdAt: 5, prompt: "刚发的问题" },
  ]);
  expect(merged.map((turn) => [turn.id, turn.reply])).toEqual([["t0", "很早的回答"], ["u1", "正在写的回答"], ["u2", undefined]]);
  expect(mergeRailTurns(undefined, merged)).toEqual(merged);
});

test("ticks are evenly spaced, centred and scrubbable", () => {
  const layout = railLayout(5, 400);
  expect(layout.spacing).toBe(18);
  expect(tickY(0, layout)).toBe((400 - 72) / 2);
  expect(turnAt(tickY(3, layout) + 4, 5, layout)).toBe(3);
  expect(turnAt(-50, 5, layout)).toBe(0);
  expect(turnAt(9_999, 5, layout)).toBe(4);
  expect(railLayout(1_000, 400).spacing).toBe(3);
});

test("hovering magnifies neighbours like a dock and the current turn stays marked", () => {
  expect([0, 1, 2, 3, 4, 5].map((index) => tickLength(index, 3, 0))).toEqual([20, 14, 19, 26, 19, 14]);
  expect(tickLength(0, undefined, 0)).toBe(20);
  expect(tickLength(1, undefined, 0)).toBe(10);
});

test("the current turn is the last section that reached the reading position", () => {
  expect(currentTurnIndex([-300, 40, 500], 96)).toBe(1);
  expect(currentTurnIndex([200, 500], 96)).toBe(0);
  expect(currentTurnIndex([], 96)).toBeUndefined();
});
