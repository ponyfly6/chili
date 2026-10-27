import { expect, test } from "bun:test";
import type { SubmitPromptResult } from "@chili/core";
import type { ChiliEvent, SessionId } from "@chili/protocol";
import { CliTaskOutput, cliTaskExitCode } from "./task-output.js";

test("final task output selects the root final answer in content order without old, child, or reasoning content", () => {
  const records: unknown[] = [];
  const output = new CliTaskOutput((record) => records.push(record));
  output.setSession("session_root" as SessionId);
  const event = (type: string, payload: unknown, sessionId = "session_root") => output.event({
    id: "event_test", time: 1, sessionId, type, payload,
  } as ChiliEvent);
  event("message.created", { messageId: "old", role: "assistant" });
  event("message.part_committed", { messageId: "old", part: { id: "old_part", type: "text", text: "Old turn" } });
  event("message.created", { messageId: "current", role: "assistant" });
  event("message.part_committed", { messageId: "current", part: { id: "thought", type: "reasoning", text: "Private reasoning" } });
  event("message.part_committed", { messageId: "current", part: { id: "comment", type: "text", text: "Working", phase: "commentary" } });
  event("message.created", { messageId: "child", role: "assistant" }, "session_child");
  event("message.part_committed", { messageId: "child", part: { id: "child_part", type: "text", text: "Child answer" } }, "session_child");
  event("message.part_committed", { messageId: "current", part: { id: "last", type: "text", text: "Second", phase: "final_answer", ordinal: 2 } });
  event("message.part_committed", { messageId: "current", part: { id: "first", type: "text", text: "First", phase: "final_answer", ordinal: 1 } });
  output.complete({ status: "completed", turns: [], finishReason: "stop" });
  event("message.created", { messageId: "later", role: "assistant" });
  event("message.part_committed", { messageId: "later", part: { id: "later_part", type: "text", text: "Unrelated next input" } });
  expect(output.finish()).toBe(0);
  expect(output.finish()).toBe(0);
  expect(records).toEqual([{ type: "result", sessionId: "session_root", status: "completed", exitCode: 0,
    text: "First\nSecond", turnCount: 0, finishReason: "stop" }]);
});

test("cleanup failure cannot leave an earlier successful JSON result", () => {
  const records: unknown[] = [];
  const output = new CliTaskOutput((record) => records.push(record));
  output.complete({ status: "completed", turns: [] });
  output.fail(new Error("Store close failed"));
  expect(output.finish()).toBe(1);
  expect(records).toEqual([expect.objectContaining({ type: "result", status: "failed", exitCode: 1,
    error: { name: "Error", message: "Store close failed" } })]);
});

test("oversized final answers are explicitly incomplete and nonzero, with bounded retained text", () => {
  const records: Array<{ text?: string; outputTruncated?: boolean }> = [];
  const output = new CliTaskOutput((record) => records.push(record as { text?: string; outputTruncated?: boolean }));
  output.setSession("session_root" as SessionId);
  output.event({ id: "created", time: 1, sessionId: "session_root", type: "message.created",
    payload: { messageId: "answer", role: "assistant" } } as ChiliEvent);
  output.event({ id: "answer", time: 1, sessionId: "session_root", type: "message.part_committed",
    payload: { messageId: "answer", part: { id: "text", type: "text", text: "x".repeat(1_000_001) } } } as ChiliEvent);
  output.complete({ status: "completed", turns: [] });
  expect(output.finish()).toBe(3);
  expect(records.at(-1)).toMatchObject({ status: "truncated", outputTruncated: true, exitCode: 3 });
  expect(records.at(-1)?.text?.length).toBe(1_000_000);
});

test("task exit classification preserves cancellation, exhausted turns and provider limit signals", () => {
  const cases: Array<[SubmitPromptResult, number]> = [
    [{ status: "completed", turns: [], finishReason: "stop" }, 0],
    [{ status: "failed", turns: [], error: new Error("failure") }, 1],
    [{ status: "cancelled", turns: [] }, 130],
    [{ status: "max_turns", turns: [] }, 2],
    ...["length", "max_tokens", "max_output_tokens"].map((finishReason): [SubmitPromptResult, number] =>
      [{ status: "completed", turns: [], finishReason }, 3]),
    [{ status: "failed", turns: [], error: Object.assign(new Error("limit"), { name: "ModelOutputLimitError" }) }, 3],
  ];
  for (const [result, expected] of cases) expect(cliTaskExitCode(result)).toBe(expected);
});
