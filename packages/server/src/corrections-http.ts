import type { RuntimeDeniedCallCorrectionResult, SessionId } from "@chili/protocol";

/**
 * Host correction of an automatic-review denial (design §6.2), structurally
 * `ChiliHost["correctDeniedCall"]`. Correcting never runs the tool.
 */
export interface RuntimeCorrectionController {
  correctDeniedCall(input: { rootSessionId: SessionId; callId: string; idempotencyKey?: string }): Promise<
    | RuntimeDeniedCallCorrectionResult
    | { status: "not_found" | "used" | "unavailable"; callId: string; message: string }>;
}

export interface CorrectionHttpResult {
  status: number;
  body: RuntimeDeniedCallCorrectionResult | { error: { message: string; code: string } };
}

/** `POST /sessions/{rootId}/tool-calls/{id}/correct`. */
export async function correctDeniedCallOverHttp(input: {
  controller: RuntimeCorrectionController;
  rootSessionId: SessionId;
  callId: string;
  idempotencyKey?: string;
}): Promise<CorrectionHttpResult> {
  const result = await input.controller.correctDeniedCall({ rootSessionId: input.rootSessionId, callId: input.callId,
    ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }) });
  switch (result.status) {
    case "corrected":
    case "replayed":
      return { status: 200, body: { callId: result.callId, status: result.status, actorSessionId: result.actorSessionId } };
    case "not_found":
      return { status: 404, body: { error: { message: result.message, code: "correction_not_found" } } };
    case "used":
      return { status: 409, body: { error: { message: result.message, code: "correction_used" } } };
    case "unavailable":
      return { status: 409, body: { error: { message: result.message, code: "correction_unavailable" } } };
  }
}
