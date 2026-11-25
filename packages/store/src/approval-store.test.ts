import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { AgentPath, ApprovalCard, ApprovalId, RuntimeEvent, SessionId, TimestampMs, ToolCallId, TurnId } from "@chili/protocol";
import { ApprovalStateConflictError, SqliteEventStore } from "./sqlite-event-store.js";

const rootSessionId = "session_approval_root" as SessionId;
const childSessionId = "session_approval_child" as SessionId;
const turnId = "turn_approval" as TurnId;
const callId = "call_approval" as ToolCallId;
const approvalId = "approval_card_1" as ApprovalId;

const card: ApprovalCard = {
  rootSessionId,
  rootTurnId: turnId,
  actorSessionId: childSessionId,
  actorLabel: "tester (/root/tester)",
  toolName: "bash",
  action: "curl http://localhost:3000",
  cwd: "/repo",
  background: false,
  justification: "reach the local test server",
  grants: [{ kind: "loopback", label: "connect localhost:3000/tcp" }],
  options: ["allow_once", "allow_session", "deny", "deny_with_feedback"],
  planDigest: "plan_1",
};

function seed(): RuntimeEvent[] {
  return [
    { id: "event_root", type: "session.created", time: 1 as TimestampMs, sessionId: rootSessionId, payload: { sessionId: rootSessionId, cwd: "/repo" } },
    {
      id: "event_child", type: "session.created", time: 1 as TimestampMs, sessionId: childSessionId,
      payload: { sessionId: childSessionId, cwd: "/repo", agent: { parentSessionId: rootSessionId, name: "tester", path: "/root/tester" as AgentPath, policy: {} } },
    },
    { id: "event_turn", type: "turn.started", time: 2 as TimestampMs, sessionId: childSessionId, payload: { turnId } },
    { id: "event_tool", type: "tool.call_started", time: 2 as TimestampMs, sessionId: childSessionId, payload: { turnId, callId, toolName: "bash", input: { command: card.action } } },
    {
      id: "event_requested", type: "approval.requested", time: 3 as TimestampMs, sessionId: childSessionId,
      payload: { approvalId, callId, permission: "bash", patterns: [card.action], revision: 1, card },
    },
  ];
}

function resolved(id: string, revision: number | undefined, extra: Record<string, unknown> = {}): RuntimeEvent {
  return {
    id, type: "approval.resolved", time: 4 as TimestampMs, sessionId: childSessionId,
    payload: { approvalId, decision: "allow_once", ...(revision === undefined ? {} : { revision }), ...extra },
  } as RuntimeEvent;
}

test("child approvals are listed under their root conversation with card and revision", async () => {
  const store = new SqliteEventStore(":memory:");
  try {
    await store.appendMany(seed());
    const [row] = await store.pendingApprovals(rootSessionId);
    expect(row).toMatchObject({ id: approvalId, sessionId: childSessionId, rootSessionId, actorSessionId: childSessionId, revision: 1, card, status: "pending" });
    expect(await store.pendingApprovals(childSessionId)).toHaveLength(1);
    expect(await store.pendingApprovals("session_unrelated" as SessionId)).toEqual([]);

    const snapshot = await store.runtimeSnapshot({ sessionId: childSessionId });
    const requested = snapshot.events.find((event) => event.type === "approval.requested");
    expect(requested?.payload).toMatchObject({ approvalId, revision: 1, card });
  } finally { store.close(); }
});

test("a revision resolves at most once; replays and stale revisions write nothing", async () => {
  const store = new SqliteEventStore(":memory:");
  try {
    await store.appendMany(seed());
    await store.append(resolved("event_resolve_1", 1, { decision: "deny_with_feedback", feedback: "use port 4000", requestKey: "click-1" }));
    expect(await store.approval(approvalId)).toMatchObject({
      status: "resolved", decision: "deny_with_feedback", feedback: "use port 4000", revision: 2, resolutionKey: "click-1",
    });

    await expect(store.append(resolved("event_resolve_dup", 1))).rejects.toBeInstanceOf(ApprovalStateConflictError);
    await expect(store.append(resolved("event_resolve_stale", 2))).rejects.toBeInstanceOf(ApprovalStateConflictError);
    expect(await store.events({ type: "approval.resolved" })).toHaveLength(1);
    expect(await store.approval(approvalId)).toMatchObject({ decision: "deny_with_feedback", revision: 2 });

    // Historical system closures carry no revision and stay idempotent no-ops.
    await store.append(resolved("event_resolve_legacy", undefined, { decision: "deny", closure: "interrupted" }));
    expect(await store.approval(approvalId)).toMatchObject({ decision: "deny_with_feedback", revision: 2 });
  } finally { store.close(); }
});

test("two hosts racing on one database commit exactly one resolution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-approval-cas-"));
  const path = join(dir, "events.sqlite");
  const first = new SqliteEventStore(path);
  const second = new SqliteEventStore(path);
  try {
    await first.appendMany(seed());
    const outcomes = await Promise.allSettled([
      first.append(resolved("event_host_a", 1, { decision: "allow_once", requestKey: "host-a" })),
      second.append(resolved("event_host_b", 1, { decision: "deny", requestKey: "host-b" })),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(ApprovalStateConflictError);
    expect(await second.events({ type: "approval.resolved" })).toHaveLength(1);
  } finally {
    second.close();
    first.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("recovery after a host restart closes orphaned card approvals with an interrupted closure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-approval-restart-"));
  const path = join(dir, "events.sqlite");
  const crashed = new SqliteEventStore(path);
  await crashed.appendMany(seed());
  crashed.close();
  const restarted = new SqliteEventStore(path);
  try {
    let ids = 0;
    const recovered = await restarted.reconcileStaleTurns({ staleBefore: 100, now: 101, createId: (prefix) => `${prefix}_${ids++}` });
    expect(recovered.filter((event) => event.type === "approval.resolved").map((event) => event.payload)).toEqual([
      { approvalId, decision: "deny", feedback: expect.stringContaining("interrupted"), closure: "interrupted" },
    ]);
    expect(await restarted.pendingApprovals(rootSessionId)).toEqual([]);
    expect(await restarted.approval(approvalId)).toMatchObject({ status: "resolved", closure: "interrupted", revision: 2 });
    // A late client decision for the closed revision is refused by the store.
    await expect(restarted.append(resolved("event_late_click", 1))).rejects.toBeInstanceOf(ApprovalStateConflictError);
  } finally {
    restarted.close();
    await rm(dir, { recursive: true, force: true });
  }
});
