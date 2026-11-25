import { expect, test } from "bun:test";
import type { ChiliEvent, SessionId, TimestampMs, ToolCallId, TurnId } from "@chili/protocol";
import { applyRuntimeEvent, chatSessionView, createRuntimeView } from "./projection.js";

const sessionId = "session_root" as SessionId;

function denied(callId: string, review: Record<string, unknown>): ChiliEvent[] {
  const id = callId as ToolCallId;
  return [
    { id: `${callId}-1`, type: "tool.call_started", time: 2 as TimestampMs, sessionId,
      payload: { turnId: "turn_1" as TurnId, callId: id, toolName: "bash", input: { command: "curl http://127.0.0.1:9/" } } },
    // Observations (classifier, reviewer timings) never decide whether a call is correctable.
    { id: `${callId}-2`, type: "tool.call_updated", time: 3 as TimestampMs, sessionId,
      payload: { callId: id, status: "validating", metadata: { reviewObservation: true, review: { classifierEligible: true } } } },
    { id: `${callId}-3`, type: "tool.call_updated", time: 4 as TimestampMs, sessionId,
      payload: { callId: id, status: "validating", metadata: { review } } },
    { id: `${callId}-4`, type: "tool.call_finished", time: 5 as TimestampMs, sessionId,
      payload: { callId: id, status: "failed", reviewDenialReason: String(review.reason ?? "denied") } },
  ];
}

test("only a complete-model denial is projected as correctable", () => {
  const view = createRuntimeView();
  const events: ChiliEvent[] = [
    { id: "s", type: "session.created", time: 1 as TimestampMs, sessionId, payload: { sessionId, cwd: "/repo" } },
    ...denied("call_model", { decision: "deny", source: "model", reason: "Not part of the task." }),
    ...denied("call_extension", { decision: "deny", source: "extension", reason: "Extension veto." }),
    ...denied("call_policy", { decision: "deny", source: "policy", reason: "Hard denial." }),
  ];
  for (const event of events) applyRuntimeEvent(view, event);
  const tools = chatSessionView(view, { sessionId }).items.filter((item) => item.kind === "tool");
  expect(Object.fromEntries(tools.map((tool) => [tool.id, tool.kind === "tool" ? tool.correctable ?? false : false])))
    .toEqual({ call_model: true, call_extension: false, call_policy: false });
});
