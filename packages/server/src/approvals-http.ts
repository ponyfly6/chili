import {
  type ApprovalDecisionAction,
  type ApprovalId,
  type RuntimeApprovalResolveRequest,
  type RuntimeApprovalResolveResult,
  type SessionId,
} from "@chili/protocol";
import type { ApprovalRow } from "@chili/store";

/**
 * Host approval queue as seen by HTTP (structurally `DeferredApprovalQueue`).
 * Resolution is CAS on `approvalId + revision`; presence declares which root
 * conversations have an interactive client (design §6.1).
 */
export interface RuntimeApprovalController {
  resolve(input: {
    rootSessionId: SessionId;
    approvalId: string;
    revision: number;
    action: ApprovalDecisionAction;
    feedback?: string;
    idempotencyKey?: string;
  }): Promise<RuntimeApprovalControllerResult>;
  attachClient(registration: { rootSessionId: SessionId; kind?: string }): { readonly id: string; detach(): void };
}

export type RuntimeApprovalControllerResult =
  | { status: "resolved" | "replayed"; approvalId: string; decision: { action: ApprovalDecisionAction; feedback?: string }; revision: number }
  | { status: "not_found" | "invalid" | "forbidden"; approvalId: string; message: string }
  | { status: "conflict"; approvalId: string; reason: string; message: string; revision?: number };

export interface ApprovalHttpResult {
  status: number;
  body: RuntimeApprovalResolveResult | { error: { message: string; code: string; revision?: number } };
}

/** Map one client decision to an HTTP outcome; never resolves anything outside the queue. */
export async function resolveApprovalOverHttp(input: {
  controller: RuntimeApprovalController;
  readApproval?: (approvalId: string) => Promise<ApprovalRow | undefined>;
  rootSessionId: SessionId;
  approvalId: string;
  request: RuntimeApprovalResolveRequest;
}): Promise<ApprovalHttpResult> {
  const { rootSessionId, approvalId, request } = input;
  const result = await input.controller.resolve({ rootSessionId, approvalId, ...request });
  switch (result.status) {
    case "resolved":
    case "replayed":
      return { status: 200, body: resolveResult(approvalId, result.status, result.decision.action, result.revision, result.decision.feedback) };
    case "invalid":
      return failure(400, "approval_invalid", result.message);
    case "forbidden":
      return failure(403, "approval_forbidden", result.message);
    case "conflict":
      return failure(409, `approval_${result.reason}`, result.message, result.revision);
    case "not_found": {
      // The waiter may be gone (another host, a restart, an evicted history
      // entry). Durable state still answers idempotent replays and conflicts.
      const row = await input.readApproval?.(approvalId);
      if (!row || (row.rootSessionId ?? row.sessionId) !== rootSessionId) return failure(404, "approval_not_found", result.message);
      if (row.status === "resolved" && row.decision && !row.closure && request.idempotencyKey !== undefined
        && row.resolutionKey === request.idempotencyKey && row.revision !== undefined) {
        return { status: 200, body: resolveResult(approvalId, "replayed", row.decision, row.revision, row.feedback) };
      }
      return failure(409, row.status === "resolved" ? "approval_closed" : "approval_orphaned", row.status === "resolved"
        ? "Approval is no longer pending."
        : "Approval has no live waiter on this host. It will be closed when its conversation is recovered.", row.revision);
    }
  }
}

function resolveResult(
  approvalId: string,
  status: "resolved" | "replayed",
  decision: ApprovalDecisionAction,
  revision: number,
  feedback?: string,
): RuntimeApprovalResolveResult {
  return { approvalId: approvalId as ApprovalId, status, decision, revision, ...(feedback === undefined ? {} : { feedback }) };
}

function failure(status: number, code: string, message: string, revision?: number): ApprovalHttpResult {
  return { status, body: { error: { message, code, ...(revision === undefined ? {} : { revision }) } } };
}

const ATTACHED_FRAME = (clientId: string, rootSessionId: SessionId) =>
  new TextEncoder().encode(`event: attached\ndata: ${JSON.stringify({ clientId, rootSessionId })}\n\n`);
const HEARTBEAT_FRAME = new TextEncoder().encode(": heartbeat\n\n");

/**
 * Server-sent presence channel: while this response is open, the root
 * conversation has an interactive approval client. Cards themselves travel on
 * the normal event stream; closing the connection detaches the client.
 */
export function approvalPresenceResponse(input: {
  controller: RuntimeApprovalController;
  rootSessionId: SessionId;
  request: Request;
  kind?: string;
  heartbeatMs?: number;
}): Response {
  const handle = input.controller.attachClient({ rootSessionId: input.rootSessionId, kind: input.kind ?? "sdk" });
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let finished = false;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (heartbeat) clearInterval(heartbeat);
    input.request.signal.removeEventListener("abort", finish);
    handle.detach();
    try { stream?.close(); } catch { /* already cancelled */ }
  };
  input.request.signal.addEventListener("abort", finish, { once: true });
  if (input.request.signal.aborted) finish();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      if (finished) {
        controller.close();
        return;
      }
      controller.enqueue(ATTACHED_FRAME(handle.id, input.rootSessionId));
      heartbeat = setInterval(() => {
        try { controller.enqueue(HEARTBEAT_FRAME); } catch { finish(); }
      }, Math.max(10, input.heartbeatMs ?? 15_000));
      (heartbeat as { unref?: () => void }).unref?.();
    },
    cancel() {
      finish();
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    },
  });
}
