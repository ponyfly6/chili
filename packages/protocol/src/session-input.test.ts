import { expect, test } from "bun:test";
import { parseChiliEvent, parseRuntimeSessionInput } from "./runtime-validation.js";

const input = {
  inputId: "input_1",
  submissionId: "submission_1",
  sessionId: "session_1",
  mode: "queue",
  state: "settled",
  revision: 2,
  sequence: 1,
  text: "Review the patch",
  acceptedAt: 1,
  updatedAt: 2,
  messageId: "message_prompt",
  turnId: "turn_initial",
  outcome: "completed",
};

test("session inputs retain a result message separately from the admitted prompt", () => {
  expect<unknown>(parseRuntimeSessionInput(input)).toEqual(input);
  const completed = { ...input, resultMessageId: "message_final" };
  expect<unknown>(parseRuntimeSessionInput(completed)).toEqual(completed);
  const event = {
    id: "event_queue",
    type: "session.input_queue_changed",
    sessionId: input.sessionId,
    time: 2,
    payload: {
      sessionId: input.sessionId,
      paused: false,
      revision: 2,
      pendingCount: 0,
      interruptedCount: 0,
      items: [completed],
    },
  };
  expect<unknown>(parseChiliEvent(event)).toEqual(event);
});

test("result message identifiers reject malformed persisted pointers", () => {
  for (const resultMessageId of [null, 7, {}, "", "message\nother", "x".repeat(513)]) {
    expect(() => parseRuntimeSessionInput({ ...input, resultMessageId })).toThrow("resultMessageId");
  }
});

test("only the runtime agent channel attributes an input to an agent", async () => {
  const { agentInputBody, agentInputSender } = await import("./session-input.js");
  expect(agentInputSender("agent:child", "[Agent /root/engineering-health] __probe__")).toBe("/root/engineering-health");
  expect(agentInputSender("agent:child", "[Agent /root] read package")).toBe("/root");
  expect(agentInputSender("local", "[Agent /root/engineering-health] typed by a person")).toBeUndefined();
  expect(agentInputSender("agent:child", "[Agent /root//x] malformed")).toBeUndefined();
  expect(agentInputBody("[Agent /root/engineering-health] __probe__", "/root/engineering-health")).toBe("__probe__");
  expect(parseRuntimeSessionInput({ ...input, senderAgentPath: "/root/engineering-health" }).senderAgentPath).toBe("/root/engineering-health");
  expect(() => parseRuntimeSessionInput({ ...input, senderAgentPath: "root" })).toThrow("canonical absolute agent path");
});

test("runtime notices require trusted source identity and parse only the generated header", async () => {
  const { runtimeInputNotice } = await import("./runtime-notice.js");
  const text = "Background process p (echo ') failed') exited on signal SIGTERM after 7 ms.\nUnread output:\nfinished";
  expect(runtimeInputNotice("notice:process:p", text)).toEqual({ kind: "process", processId: "p", status: "exited" });
  expect(runtimeInputNotice("notice:process:q", text)).toBeUndefined();
  expect(runtimeInputNotice("local", text)).toBeUndefined();
  expect(runtimeInputNotice("remote:device", text)).toBeUndefined();
  expect(runtimeInputNotice("notice:agent:a:i", "Agent /root/worker finished input i (failed).\nIt left no final response."))
    .toEqual({ kind: "agent", agentId: "a", inputId: "i", outcome: "failed" });
});

test("runtime notice summaries expose display fields of the generated header", async () => {
  const { runtimeNoticeSummary } = await import("./runtime-notice.js");
  expect(runtimeNoticeSummary({ kind: "process", processId: "p", status: "exited" },
    "Background process p (bun test (unit)) exited with code 1 after 4200 ms.\nUnread output:\n1 fail\n")).toEqual({
    kind: "process", processId: "p", status: "exited", command: "bun test (unit)", exitCode: 1, durationMs: 4200,
    output: "1 fail", body: "Unread output:\n1 fail",
  });
  expect(runtimeNoticeSummary({ kind: "process", processId: "p", status: "failed" }, "Background process p (x) failed after 3 ms.\nspawn ENOENT"))
    .toEqual({ kind: "process", processId: "p", status: "failed", command: "x", durationMs: 3, body: "spawn ENOENT" });
  expect(runtimeNoticeSummary({ kind: "agent", agentId: "a", inputId: "i", outcome: "completed" },
    "Agent /root/worker finished input i (completed).\nFinal response:\nAll green.")).toEqual({
    kind: "agent", agentId: "a", inputId: "i", outcome: "completed", agentPath: "/root/worker",
    finalResponse: "All green.", body: "Final response:\nAll green.",
  });
});
