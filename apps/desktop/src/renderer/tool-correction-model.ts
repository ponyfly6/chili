import type { RuntimeToolCallView } from "@chili/sdk";

/**
 * Mis-denial correction in auto-review (design §6.2). Only an explicit deny
 * from the full approval model can be corrected; hard denials, extension
 * vetoes and reviewer failures cannot. Clicking never runs the tool: the host
 * records a one-time fingerprint that lets the exact same call through once
 * when the model re-sends it.
 */

export const CORRECTION_BUTTON_LABEL = "批准这个动作一次";
export const CORRECTION_RECORDED_MESSAGE = "已记录，模型重发完全相同的调用时会放行一次";

export type ToolCorrectionStatus =
  | { kind: "available" }
  | { kind: "submitting" }
  | { kind: "recorded" }
  | { kind: "failed"; message: string };

interface ReviewRecord {
  decision?: unknown;
  source?: unknown;
  reviewer?: { decision?: unknown };
}

/** True when the full approval model explicitly denied this call. */
export function isModelDeniedCall(call: Pick<RuntimeToolCallView, "reviewDenialReason" | "metadata"> | undefined): boolean {
  if (!call || call.reviewDenialReason === undefined) return false;
  // A runtime that persists the denial source names it directly.
  const persisted = (call as { reviewDenialSource?: unknown }).reviewDenialSource;
  if (persisted !== undefined) return persisted === "model";
  const review = call.metadata?.review as ReviewRecord | undefined;
  if (!review || typeof review !== "object") return false;
  if (review.decision === "deny") return review.source === "model";
  // Shadow classifier records keep the full reviewer's verdict next to the score.
  return review.reviewer?.decision === "deny";
}

/** Stable per call, so a repeated click records one correction. */
export function correctionIdempotencyKey(callId: string): string {
  return `desktop_correct_${callId}`.slice(0, 200);
}

export function correctionMessage(status: ToolCorrectionStatus): string | undefined {
  if (status.kind === "recorded") return CORRECTION_RECORDED_MESSAGE;
  if (status.kind === "failed") return `未能记录：${status.message}`;
  return undefined;
}
