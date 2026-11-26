import { expect, test } from "bun:test";
import type { AgentPath, ApprovalCard, ApprovalId, ChiliEvent, SessionId, TimestampMs, ToolCallId, TurnId } from "@chili/protocol";
import { HttpRuntimeClient, RuntimeHttpError } from "./client.js";
import { applyRuntimeEvent, chatSessionView, createRuntimeView, pendingApprovals } from "./projection.js";

const root = "session_root" as SessionId;
const child = "session_child" as SessionId;
const callId = "call_child" as ToolCallId;
const approvalId = "approval_child" as ApprovalId;
const card: ApprovalCard = {
  rootSessionId: root,
  rootTurnId: "turn_root" as TurnId,
  actorSessionId: child,
  actorLabel: "tester (/root/tester)",
  toolName: "bash",
  action: "curl http://localhost:3000",
  cwd: "/repo",
  background: true,
  justification: "reach the dev server",
  grants: [{ kind: "loopback", label: "connect localhost:3000/tcp" }],
  options: ["allow_once", "allow_session", "deny", "deny_with_feedback"],
  planDigest: "plan_1",
};

function events(): ChiliEvent[] {
  return [
    { id: "e1", type: "session.created", time: 1 as TimestampMs, sessionId: root, payload: { sessionId: root, cwd: "/repo" } },
    { id: "e2", type: "session.created", time: 1 as TimestampMs, sessionId: child,
      payload: { sessionId: child, cwd: "/repo", agent: { parentSessionId: root, name: "tester", path: "/root/tester" as AgentPath, policy: {} } } },
    { id: "e3", type: "session.status_changed", time: 2 as TimestampMs, sessionId: root, payload: { sessionId: root, status: "running" } },
    { id: "e4", type: "tool.call_started", time: 3 as TimestampMs, sessionId: child,
      payload: { turnId: "turn_child" as TurnId, callId, toolName: "bash", input: { command: card.action } } },
    { id: "e5", type: "approval.requested", time: 4 as TimestampMs, sessionId: child,
      payload: { approvalId, callId, permission: "bash", patterns: [], revision: 1, card } },
  ];
}

test("a sub-agent card is pending in its root conversation with actor, grants, options and revision", () => {
  const view = createRuntimeView();
  for (const event of events()) applyRuntimeEvent(view, event);
  expect(pendingApprovals(view, root).map((approval) => [approval.id, approval.revision, approval.actorSessionId])).toEqual([[approvalId, 1, child]]);
  expect(pendingApprovals(view, child)).toHaveLength(1);

  const rootView = chatSessionView(view, { sessionId: root });
  expect(rootView.status).toBe("waiting_for_approval");
  expect(rootView.pendingApprovals).toEqual([expect.objectContaining({
    id: approvalId, revision: 1, rootSessionId: root, actorSessionId: child, card, toolName: "bash",
  })]);
  const childTool = chatSessionView(view, { sessionId: child }).items.find((item) => item.kind === "tool");
  expect(childTool).toMatchObject({ waitingForApproval: true, displayStatus: "waiting_permission" });

  applyRuntimeEvent(view, { id: "e6", type: "approval.resolved", time: 5 as TimestampMs, sessionId: child,
    payload: { approvalId, decision: "deny_with_feedback", feedback: "use port 4000", revision: 1, requestKey: "k" } });
  applyRuntimeEvent(view, { id: "e7", type: "tool.call_finished", time: 6 as TimestampMs, sessionId: child,
    payload: { callId, status: "failed", reviewDenialReason: "use port 4000" } });
  expect(pendingApprovals(view, root)).toEqual([]);
  expect(view.approvals[approvalId]).toMatchObject({ status: "resolved", decision: "deny_with_feedback", revision: 2, feedback: "use port 4000" });
  expect(chatSessionView(view, { sessionId: child }).items.find((item) => item.kind === "tool")).toMatchObject({ displayStatus: "rejected" });
});

test("closures are not shown as human rejections", () => {
  const view = createRuntimeView();
  for (const event of events()) applyRuntimeEvent(view, event);
  applyRuntimeEvent(view, { id: "e6", type: "approval.resolved", time: 5 as TimestampMs, sessionId: child,
    payload: { approvalId, decision: "deny", revision: 1, closure: "cancelled" } });
  applyRuntimeEvent(view, { id: "e7", type: "tool.call_finished", time: 6 as TimestampMs, sessionId: child,
    payload: { callId, status: "cancelled" } });
  expect(view.approvals[approvalId]).toMatchObject({ closure: "cancelled" });
  expect(chatSessionView(view, { sessionId: child }).items.find((item) => item.kind === "tool")).toMatchObject({ displayStatus: "cancelled" });
});

test("resolveApproval posts action, revision, feedback and an idempotency key to the root conversation", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = new HttpRuntimeClient({
    baseUrl: "http://runtime.test",
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url: String(input), body });
      if (body.idempotencyKey === "stale") return Response.json({ error: { message: "Approval revision 1 is stale", code: "approval_revision_mismatch" } }, { status: 409 });
      return Response.json({ approvalId, status: "resolved", decision: body.action, revision: 2, ...(body.feedback ? { feedback: body.feedback } : {}) });
    }) as typeof fetch,
  });
  expect(await client.resolveApproval({ rootSessionId: root, approvalId, revision: 1, action: "deny_with_feedback", feedback: "use 4000" }))
    .toEqual({ approvalId, status: "resolved", decision: "deny_with_feedback", revision: 2, feedback: "use 4000" });
  expect(requests[0]?.url).toBe("http://runtime.test/sessions/session_root/approvals/approval_child/resolve");
  expect(requests[0]?.body).toMatchObject({ action: "deny_with_feedback", revision: 1, feedback: "use 4000" });
  expect(String(requests[0]?.body.idempotencyKey)).toMatch(/^approval_click_/u);

  const conflict = await client.resolveApproval({ rootSessionId: root, approvalId, revision: 1, action: "allow_once", idempotencyKey: "stale" })
    .catch((error: unknown) => error);
  expect(conflict).toBeInstanceOf(RuntimeHttpError);
  expect(conflict).toMatchObject({ status: 409 });
});

test("attachApprovalClient reports attachment and ends quietly when aborted", async () => {
  let cancelled = false;
  const client = new HttpRuntimeClient({
    baseUrl: "http://runtime.test",
    fetch: (async (input: string | URL | Request) => {
      expect(String(input)).toBe("http://runtime.test/sessions/session_root/approvals/attach?kind=tui&interactive=true");
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode("event: attached\ndata: {}\n\n")); },
        cancel() { cancelled = true; },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch,
  });
  const controller = new AbortController();
  let attached = 0;
  const holding = client.attachApprovalClient({ interactive: true, rootSessionId: root, kind: "tui", signal: controller.signal, onAttached: () => { attached += 1; controller.abort(); } });
  await holding;
  expect(attached).toBe(1);
  expect(cancelled).toBe(true);
});
