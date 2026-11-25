import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolCorrection } from "./ConversationTimeline.js";
import { CORRECTION_RECORDED_MESSAGE, correctionIdempotencyKey, isModelDeniedCall } from "./tool-correction-model.js";

const denied = (review: unknown, extra: Record<string, unknown> = {}) => ({ reviewDenialReason: "Not what the user asked for.", metadata: { review }, ...extra });

test("only an explicit deny by the full approval model can be corrected", () => {
  expect(isModelDeniedCall(denied({ decision: "deny", source: "model", reason: "Not asked for" }))).toBe(true);
  // Hard denials and other policy refusals, extension vetoes and human denials are never correctable.
  expect(isModelDeniedCall(denied({ decision: "deny", source: "policy", reason: "This is never allowed in the sandboxed modes." }))).toBe(false);
  expect(isModelDeniedCall(denied({ decision: "deny", source: "extension" }))).toBe(false);
  expect(isModelDeniedCall(denied({ decision: "deny", source: "user" }))).toBe(false);
  // A reviewer failure publishes no review decision and no denial reason.
  expect(isModelDeniedCall({ metadata: {} })).toBe(false);
  expect(isModelDeniedCall({ reviewDenialReason: "x" })).toBe(false);
  expect(isModelDeniedCall(undefined)).toBe(false);
  // An allowed call is not a denial even with a model source.
  expect(isModelDeniedCall({ metadata: { review: { decision: "deny", source: "model" } } })).toBe(false);
  // Shadow records keep the reviewer verdict; a persisted source wins when present.
  expect(isModelDeniedCall(denied({ classifier: { outcome: "low" }, reviewer: { decision: "deny" } }))).toBe(true);
  expect(isModelDeniedCall(denied({ decision: "deny", source: "model" }, { reviewDenialSource: "policy" }))).toBe(false);
  expect(isModelDeniedCall(denied(undefined, { reviewDenialSource: "model" }))).toBe(true);
  expect(correctionIdempotencyKey("call_1")).toBe("desktop_correct_call_1");
});

test("the correction control offers one click and then confirms what will happen", () => {
  const available = renderToStaticMarkup(<ToolCorrection status={{ kind: "available" }} correct={() => undefined} />);
  expect(available).toContain(">批准这个动作一次</button>");
  const submitting = renderToStaticMarkup(<ToolCorrection status={{ kind: "submitting" }} correct={() => undefined} />);
  expect(submitting).toContain('disabled=""');
  const recorded = renderToStaticMarkup(<ToolCorrection status={{ kind: "recorded" }} correct={() => undefined} />);
  expect(recorded).not.toContain("<button");
  expect(recorded).toContain(CORRECTION_RECORDED_MESSAGE);
  expect(CORRECTION_RECORDED_MESSAGE).toBe("已记录，模型重发完全相同的调用时会放行一次");
  const failed = renderToStaticMarkup(<ToolCorrection status={{ kind: "failed", message: "当前运行时不支持纠正误拒" }} correct={() => undefined} />);
  expect(failed).toContain('role="alert"');
  expect(failed).toContain(">批准这个动作一次</button>");
});
