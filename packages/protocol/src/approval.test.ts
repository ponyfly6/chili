import { expect, test } from "bun:test";
import {
  escapeApprovalDisplayText,
  parseApprovalCard,
  parseRuntimeApprovalResolveRequest,
  parseRuntimeApprovalResolveResult,
  type ApprovalCard,
} from "./approval.js";
import { parseChiliEvent } from "./runtime-validation.js";

const card: ApprovalCard = {
  rootSessionId: "session_root" as ApprovalCard["rootSessionId"],
  rootTurnId: "turn_1" as ApprovalCard["rootTurnId"],
  actorSessionId: "session_child" as ApprovalCard["actorSessionId"],
  actorLabel: "reviewer (/root/reviewer)",
  toolName: "bash",
  action: "curl -s http://localhost:3000/health\nprintf '\\033[2J'",
  cwd: "/repo",
  background: false,
  justification: "integration test needs the local server",
  grants: [{ kind: "loopback", label: "connect localhost:3000/tcp" }],
  options: ["allow_once", "allow_session", "deny", "deny_with_feedback"],
  planDigest: "plan_abc123",
};

test("approval cards round-trip and keep exact action text including controls", () => {
  const withControls = { ...card, action: "echo \u001b[31mred\r" };
  expect(parseApprovalCard(withControls)).toEqual(withControls);
});

test("approval cards reject empty, repeated, unknown or extra fields", () => {
  expect(() => parseApprovalCard({ ...card, options: [] })).toThrow("must offer at least one action");
  expect(() => parseApprovalCard({ ...card, options: ["deny", "deny"] })).toThrow("must not repeat an action");
  expect(() => parseApprovalCard({ ...card, options: ["approve"] })).toThrow("card.options[0]");
  expect(() => parseApprovalCard({ ...card, grants: [{ kind: "everything", label: "x" }] })).toThrow("card.grants[0].kind");
  expect(() => parseApprovalCard({ ...card, permit: "forged" })).toThrow("unsupported field");
});

test("resolve requests enforce offered actions, positive revisions and non-empty feedback", () => {
  expect(parseRuntimeApprovalResolveRequest({ action: "allow_once", revision: 1, idempotencyKey: "click-1" }, "body", card.options))
    .toEqual({ action: "allow_once", revision: 1, idempotencyKey: "click-1" });
  expect(() => parseRuntimeApprovalResolveRequest({ action: "allow_always", revision: 1 }, "body", card.options))
    .toThrow("is not offered");
  expect(() => parseRuntimeApprovalResolveRequest({ action: "deny", revision: 0 })).toThrow("body.revision");
  expect(() => parseRuntimeApprovalResolveRequest({ action: "deny_with_feedback", revision: 1, feedback: "   " }))
    .toThrow("is required for deny_with_feedback");
  expect(parseRuntimeApprovalResolveRequest({ action: "deny_with_feedback", revision: 1, feedback: "  use port 4000 \n" }))
    .toEqual({ action: "deny_with_feedback", revision: 1, feedback: "use port 4000" });
  // Allow decisions never carry free text into the host.
  expect(parseRuntimeApprovalResolveRequest({ action: "allow_session", revision: 2, feedback: "ok" }))
    .toEqual({ action: "allow_session", revision: 2 });
  expect(() => parseRuntimeApprovalResolveRequest({ action: "deny", revision: 1, scope: "always" })).toThrow("unsupported field");
});

test("resolve results parse both fresh and replayed outcomes", () => {
  expect(parseRuntimeApprovalResolveResult({ approvalId: "approval_1", status: "replayed", decision: "deny_with_feedback", revision: 2, feedback: "no" }))
    .toEqual({ approvalId: "approval_1" as never, status: "replayed", decision: "deny_with_feedback", revision: 2, feedback: "no" });
});

test("approval events validate card, revision, closure and the new decision", () => {
  const requested = parseChiliEvent({
    id: "event_1", type: "approval.requested", time: 1, sessionId: "session_child",
    payload: { approvalId: "approval_1", callId: "call_1", permission: "bash", patterns: [card.action], revision: 1, card },
  });
  expect(requested.type).toBe("approval.requested");
  expect(() => parseChiliEvent({
    id: "event_2", type: "approval.requested", time: 1, sessionId: "session_child",
    payload: { approvalId: "approval_1", permission: "bash", patterns: [], revision: 0, card },
  })).toThrow("revision");
  expect(parseChiliEvent({
    id: "event_3", type: "approval.resolved", time: 2, sessionId: "session_child",
    payload: { approvalId: "approval_1", decision: "deny_with_feedback", feedback: "use a fixture", revision: 1, requestKey: "click-1" },
  }).type).toBe("approval.resolved");
  expect(() => parseChiliEvent({
    id: "event_4", type: "approval.resolved", time: 2, sessionId: "session_child",
    payload: { approvalId: "approval_1", decision: "deny", closure: "forgotten" },
  })).toThrow("closure");
  // Historical records without card or revision remain readable.
  expect(parseChiliEvent({
    id: "event_5", type: "approval.resolved", time: 2,
    payload: { approvalId: "approval_old", decision: "deny", feedback: "Approval expired" },
  }).type).toBe("approval.resolved");
});

test("display escaping neutralizes terminal controls and bidi overrides but keeps newlines and tabs", () => {
  expect(escapeApprovalDisplayText("a\tb\nc\u001b[2J\rd‮e")).toBe("a\tb\nc\\x1b[2J\\x0dd\\u{202e}e");
});
