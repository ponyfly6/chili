import { expect, test } from "bun:test";
import type { ChatTranscriptItem } from "@chili/sdk";
import type { MessageId, PartId, ToolCallId } from "@chili/protocol";
import { buildReadableTranscriptText } from "./readable-transcript.js";

test("details retain thinking, progress, answers and incomplete markers without protocol fields", () => {
  const items: ChatTranscriptItem[] = [{ kind: "message", id: "internal_message" as MessageId, role: "assistant", createdAt: 1, parts: [
    { type: "reasoning", id: "internal_part" as PartId, text: "**Inspecting files**\nDetailed reasoning.", completion: "cancelled" },
    { type: "text", id: "progress" as PartId, text: "Found the cause.", phase: "commentary" },
    { type: "text", id: "answer" as PartId, text: "Fixed.", phase: "final_answer" },
  ] }];
  const text = buildReadableTranscriptText(items);
  expect(text).toContain("Thinking · Stopped (incomplete)");
  expect(text).toContain("Detailed reasoning.");
  expect(text).toContain("Progress\nFound the cause.");
  expect(text).toContain("Assistant\nFixed.");
  expect(text).not.toContain("internal_message");
  expect(text).not.toContain("internal_part");
});

test("details retain full tool output and omit duplicate message tool results", () => {
  const id = "tool" as ToolCallId;
  const output = Array.from({ length: 100 }, (_, index) => `output ${index}`).join("\n");
  const items: ChatTranscriptItem[] = [
    { kind: "message", id: "message" as MessageId, role: "assistant", createdAt: 1,
      parts: [{ type: "tool_result", id: "result" as PartId, callId: id, output: "duplicate result" }] },
    { kind: "tool", id, toolName: "bash", status: "completed", displayStatus: "succeeded", waitingForApproval: false,
      updatedAt: 2, inputSummary: { title: "bash" }, input: { command: "bun test" }, output },
  ];
  const text = buildReadableTranscriptText(items);
  expect(text).toContain(output);
  expect(text).toContain("bun test");
  expect(text).not.toContain("duplicate result");
});
