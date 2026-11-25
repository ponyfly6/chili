import { expect, test } from "bun:test";
import type { ChiliEvent, SessionId, TimestampMs, ToolCallId, TurnId } from "@chili/protocol";
import { parseRuntimeEvent } from "@chili/protocol";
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

test("a persisted denial source decides correctability after a reload without review metadata", () => {
  const view = createRuntimeView();
  const finished = (callId: string, reviewDenialSource: string): ChiliEvent => ({ id: `${callId}-f`, type: "tool.call_finished",
    time: 5 as TimestampMs, sessionId, payload: { callId: callId as ToolCallId, status: "failed", reviewDenialReason: "denied",
      reviewDenialSource: reviewDenialSource as "model" } });
  const started = (callId: string): ChiliEvent => ({ id: `${callId}-s`, type: "tool.call_started", time: 2 as TimestampMs, sessionId,
    payload: { turnId: "turn_1" as TurnId, callId: callId as ToolCallId, toolName: "bash", input: { command: "true" } } });
  for (const event of [
    { id: "s", type: "session.created", time: 1 as TimestampMs, sessionId, payload: { sessionId, cwd: "/repo" } } as ChiliEvent,
    started("call_model"), finished("call_model", "model"),
    // Live metadata says model, but the persisted source is authoritative.
    ...denied("call_hard", { decision: "deny", source: "model", reason: "x" }).slice(0, 3), finished("call_hard", "hard_deny"),
  ]) applyRuntimeEvent(view, event);
  expect(view.toolCalls["call_model" as ToolCallId]?.reviewDenialSource).toBe("model");
  const tools = chatSessionView(view, { sessionId }).items.filter((item) => item.kind === "tool");
  expect(Object.fromEntries(tools.map((tool) => [tool.id, tool.kind === "tool" ? tool.correctable ?? false : false])))
    .toEqual({ call_model: true, call_hard: false });
});

test("the event validator accepts only known denial sources on review denials", () => {
  const event = (payload: Record<string, unknown>) => ({ id: "e", type: "tool.call_finished", time: 1, sessionId,
    payload: { callId: "call_1", status: "failed", ...payload } });
  expect(parseRuntimeEvent(event({ reviewDenialReason: "no", reviewDenialSource: "model" }))).toMatchObject({ payload: { reviewDenialSource: "model" } });
  expect(() => parseRuntimeEvent(event({ reviewDenialReason: "no", reviewDenialSource: "reviewer" }))).toThrow();
  expect(() => parseRuntimeEvent(event({ reviewDenialSource: "model" }))).toThrow();
});

test("a recorded correction hides the button until it expires", () => {
  const view = createRuntimeView();
  applyRuntimeEvent(view, { id: "s", type: "session.created", time: 1 as TimestampMs, sessionId, payload: { sessionId, cwd: "/repo" } });
  for (const event of denied("call_model", { decision: "deny", source: "model", reason: "no" })) applyRuntimeEvent(view, event);
  const row = () => chatSessionView(view, { sessionId }).items.find((item) => item.kind === "tool");
  expect(row()).toMatchObject({ correctable: true });
  const correction = { approvalId: "approval_correction_1" as never, deniedCallId: "call_model" as ToolCallId };
  applyRuntimeEvent(view, { id: "c1", type: "approval.correction_recorded", time: 6 as TimestampMs, sessionId,
    payload: { ...correction, rootSessionId: sessionId, actorSessionId: sessionId, toolName: "bash" } });
  expect(row()).toMatchObject({ correction: "pending" });
  expect(row()).not.toHaveProperty("correctable");
  applyRuntimeEvent(view, { id: "c2", type: "approval.correction_closed", time: 7 as TimestampMs, sessionId, payload: { ...correction, reason: "expired" } });
  expect(row()).toMatchObject({ correctable: true, correction: "expired" });
});
