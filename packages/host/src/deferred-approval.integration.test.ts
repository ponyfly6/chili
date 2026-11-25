import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import type { RuntimeEvent, SessionId, TimestampMs, ToolCallId, TurnId } from "@chili/protocol";
import { SqliteEventStore } from "@chili/store";
import {
  DeferredApprovalQueue,
  HumanApprovalClosedError,
  NO_INTERACTIVE_APPROVAL_CLIENT_REASON,
  type HumanApprovalRequest,
  type PendingHumanApproval,
} from "@chili/tools";

const root = "session_root" as SessionId;
const child = "session_child" as SessionId;
const stores: SqliteEventStore[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function request(overrides: Partial<HumanApprovalRequest> = {}): HumanApprovalRequest {
  return {
    approvalId: "approval_1",
    rootSessionId: root,
    rootTurnId: "turn_1" as TurnId,
    actorSessionId: root,
    callId: "call_1" as ToolCallId,
    toolName: "bash",
    action: "curl -sf http://localhost:3000/health",
    cwd: "/repo",
    background: false,
    justification: "integration test needs the local server",
    grants: [{ kind: "loopback", label: "connect localhost:3000/tcp" }],
    options: ["allow_once", "allow_session", "deny", "deny_with_feedback"],
    planDigest: "plan_1",
    ...overrides,
  };
}

async function fixture(options: { detachGraceMs?: number; path?: string; slowPublishMs?: number; failPublish?: () => boolean } = {}) {
  let path = options.path;
  if (!path) {
    const dir = await mkdtemp(join(tmpdir(), "chili-deferred-approval-"));
    dirs.push(dir);
    path = join(dir, "events.sqlite");
  }
  const store = new SqliteEventStore(path);
  stores.push(store);
  if (!options.path) {
    await store.append({ id: "seed_root", type: "session.created", time: 1 as TimestampMs, sessionId: root, payload: { sessionId: root, cwd: "/repo" } });
  }
  const published: RuntimeEvent[] = [];
  let ids = 0;
  const queue = new DeferredApprovalQueue({
    events: {
      publish: async (event) => {
        if (options.failPublish?.()) throw new Error("disk full");
        if (options.slowPublishMs) await Bun.sleep(options.slowPublishMs);
        await store.append(event);
        published.push(event);
      },
    },
    createId: (prefix) => `${prefix}_${++ids}`,
    ...(options.detachGraceMs === undefined ? {} : { detachGraceMs: options.detachGraceMs }),
  });
  return { store, queue, published, path };
}

function attach(queue: DeferredApprovalQueue, rootSessionId = root) {
  const seen: PendingHumanApproval[] = [];
  const closed: string[] = [];
  const handle = queue.attachClient({ interactive: true,
    rootSessionId,
    kind: "test",
    onRequest: (approval) => seen.push(approval),
    onClosed: (notice) => closed.push(`${notice.approvalId}:${notice.decision?.action ?? notice.closure}`),
  });
  return { handle, seen, closed };
}

async function nextRequest(seen: PendingHumanApproval[]): Promise<PendingHumanApproval> {
  for (let attempt = 0; attempt < 200 && seen.length === 0; attempt++) await Bun.sleep(1);
  const approval = seen.shift();
  if (!approval) throw new Error("no approval request reached the client");
  return approval;
}

test("returns unavailable without persisting anything when no interactive client is attached", async () => {
  const { queue, published } = await fixture();
  const other = attach(queue, "session_other" as SessionId);
  expect(await queue.request(request(), new AbortController().signal)).toEqual({
    status: "unavailable",
    reason: NO_INTERACTIVE_APPROVAL_CLIENT_REASON,
  });
  expect(published).toEqual([]);
  other.handle.detach();
});

for (const [action, feedback] of [
  ["allow_once", undefined],
  ["allow_session", undefined],
  ["deny", undefined],
  ["deny_with_feedback", "use the fixture server on port 4000"],
] as const) {
  test(`${action} travels from the card to the waiting gate and is persisted once`, async () => {
    const { queue, store, published } = await fixture();
    const client = attach(queue);
    const outcome = queue.request(request({ actorSessionId: child, actorLabel: "tester (/root/tester)" }), new AbortController().signal);
    const card = await nextRequest(client.seen);
    expect(card).toMatchObject({ approvalId: "approval_1", revision: 1, actorLabel: "tester (/root/tester)", grants: [{ kind: "loopback" }] });
    expect(queue.list({ rootSessionId: root }).map((item) => item.approvalId)).toEqual(["approval_1"]);

    const result = await queue.resolve({
      rootSessionId: root, approvalId: card.approvalId, revision: card.revision, action,
      ...(feedback ? { feedback: `  ${feedback}\n` } : {}), idempotencyKey: "click-1",
    });
    expect(result).toEqual({ status: "resolved", approvalId: "approval_1", revision: 2, decision: { action, ...(feedback ? { feedback } : {}) } });
    expect(await outcome).toEqual({ status: "decided", decision: { action, ...(feedback ? { feedback } : {}) } });
    expect(published.map((event) => `${event.type}@${event.sessionId}`)).toEqual([
      "approval.requested@session_child",
      "approval.resolved@session_child",
    ]);
    expect(await store.approval("approval_1")).toMatchObject({
      status: "resolved", decision: action, revision: 2, resolutionKey: "click-1", rootSessionId: root, actorSessionId: child,
      ...(feedback ? { feedback } : {}),
    });
    expect(client.closed).toEqual([`approval_1:${action}`]);
    expect(queue.list()).toEqual([]);
  });
}

test("rejects buttons that were not offered, empty feedback, stale revisions and other conversations", async () => {
  const { queue, published } = await fixture();
  const client = attach(queue);
  const outcome = queue.request(request({ options: ["allow_once", "deny", "deny_with_feedback"] }), new AbortController().signal);
  const card = await nextRequest(client.seen);
  const base = { rootSessionId: root, approvalId: card.approvalId, revision: 1 } as const;
  expect(await queue.resolve({ ...base, action: "allow_session" })).toMatchObject({ status: "invalid" });
  expect(await queue.resolve({ ...base, action: "allow_always" })).toMatchObject({ status: "invalid" });
  expect(await queue.resolve({ ...base, action: "deny_with_feedback", feedback: " \n\t" })).toMatchObject({ status: "invalid" });
  expect(await queue.resolve({ ...base, action: "deny_with_feedback" })).toMatchObject({ status: "invalid" });
  expect(await queue.resolve({ ...base, revision: 2, action: "allow_once" })).toMatchObject({ status: "conflict", reason: "revision_mismatch" });
  expect(await queue.resolve({ ...base, rootSessionId: "session_other" as SessionId, action: "allow_once" })).toMatchObject({ status: "forbidden" });
  expect(await queue.resolve({ ...base, approvalId: "approval_missing", action: "allow_once" })).toMatchObject({ status: "not_found" });
  expect(published.filter((event) => event.type === "approval.resolved")).toEqual([]);

  expect(await queue.resolve({ ...base, action: "deny" })).toMatchObject({ status: "resolved" });
  expect(await outcome).toEqual({ status: "decided", decision: { action: "deny" } });
});

test("double clicks and racing clients consume one decision; replays return the original outcome", async () => {
  const { queue, published } = await fixture({ slowPublishMs: 5 });
  const client = attach(queue);
  const second = attach(queue);
  let settled = 0;
  const outcome = queue.request(request(), new AbortController().signal).then((value) => { settled += 1; return value; });
  const card = await nextRequest(client.seen);
  const base = { rootSessionId: root, approvalId: card.approvalId, revision: card.revision } as const;

  const [click, doubleClick, otherClient] = await Promise.all([
    queue.resolve({ ...base, action: "allow_once", idempotencyKey: "tui-click" }),
    queue.resolve({ ...base, action: "allow_once", idempotencyKey: "tui-click" }),
    queue.resolve({ ...base, action: "deny", idempotencyKey: "cli-click" }),
  ]);
  expect(click).toMatchObject({ status: "resolved", decision: { action: "allow_once" } });
  expect(doubleClick).toMatchObject({ status: "replayed", decision: { action: "allow_once" } });
  expect(otherClient).toMatchObject({ status: "conflict", reason: "in_progress" });
  expect(await outcome).toEqual({ status: "decided", decision: { action: "allow_once" } });

  // SSE replay after the fact: same key is idempotent, a different key is refused.
  expect(await queue.resolve({ ...base, action: "allow_once", idempotencyKey: "tui-click" })).toMatchObject({ status: "replayed", revision: 2 });
  expect(await queue.resolve({ ...base, action: "deny", idempotencyKey: "replayed-sse" })).toMatchObject({ status: "conflict", reason: "already_resolved" });
  expect(published.filter((event) => event.type === "approval.resolved")).toHaveLength(1);
  expect(settled).toBe(1);
  second.handle.detach();
});

test("cancellation closes the pending card, notifies clients and rejects with the signal reason", async () => {
  const { queue, store, published } = await fixture();
  const client = attach(queue);
  const controller = new AbortController();
  const outcome = settle(queue.request(request(), controller.signal));
  const card = await nextRequest(client.seen);
  const reason = new Error("turn interrupted");
  controller.abort(reason);
  expect(await outcome).toBe(reason);
  expect(published.at(-1)).toMatchObject({ type: "approval.resolved", payload: { approvalId: "approval_1", decision: "deny", closure: "cancelled", revision: 1 } });
  expect(await store.approval("approval_1")).toMatchObject({ status: "resolved", closure: "cancelled" });
  expect(client.closed).toEqual(["approval_1:cancelled"]);
  expect(await queue.resolve({ rootSessionId: root, approvalId: card.approvalId, revision: 1, action: "allow_once" }))
    .toMatchObject({ status: "conflict", reason: "closed" });
});

test("a cancellation that arrives while the request is still being written closes it right after", async () => {
  const { queue, published } = await fixture({ slowPublishMs: 10 });
  const client = attach(queue);
  const controller = new AbortController();
  const outcome = queue.request(request(), controller.signal);
  controller.abort(new Error("cancelled early"));
  await expect(outcome).rejects.toThrow("cancelled early");
  expect(published.map((event) => event.type)).toEqual(["approval.requested", "approval.resolved"]);
  expect(published[1]?.payload).toMatchObject({ closure: "cancelled" });
  expect(client.seen).toEqual([]);
});

test("a decision that races cancellation is persisted but never consumed", async () => {
  const { queue } = await fixture({ slowPublishMs: 10 });
  const client = attach(queue);
  const controller = new AbortController();
  const outcome = settle(queue.request(request(), controller.signal));
  const card = await nextRequest(client.seen);
  const resolving = queue.resolve({ rootSessionId: root, approvalId: card.approvalId, revision: 1, action: "allow_once" });
  controller.abort(new Error("stopped"));
  expect(await outcome).toMatchObject({ message: "stopped" });
  expect(await resolving).toMatchObject({ status: "resolved" });
});

test("pending approvals close as unavailable after the last client stays detached past the grace period", async () => {
  const { queue, published } = await fixture({ detachGraceMs: 20 });
  const client = attach(queue);
  const outcome = queue.request(request(), new AbortController().signal);
  await nextRequest(client.seen);
  client.handle.detach();

  // A reconnect inside the grace period keeps the card alive and re-delivers it.
  await Bun.sleep(5);
  const reconnected = attach(queue);
  expect((await nextRequest(reconnected.seen)).approvalId).toBe("approval_1");
  await Bun.sleep(40);
  expect(queue.list()).toHaveLength(1);

  reconnected.handle.detach();
  expect(await outcome).toEqual({ status: "unavailable", reason: NO_INTERACTIVE_APPROVAL_CLIENT_REASON });
  expect(published.at(-1)?.payload).toMatchObject({ closure: "unavailable" });
});

test("closing a conversation or the host rejects waiters and refuses new requests", async () => {
  const { queue, published } = await fixture();
  attach(queue);
  attach(queue, "session_second" as SessionId);
  const first = settle(queue.request(request(), new AbortController().signal));
  const second = settle(queue.request(request({ approvalId: "approval_2", rootSessionId: "session_second" as SessionId, actorSessionId: "session_second" as SessionId }), new AbortController().signal));
  while (queue.list().length < 2) await Bun.sleep(1);

  await queue.closeSession(root);
  expect(await first).toBeInstanceOf(HumanApprovalClosedError);
  expect(queue.list().map((item) => item.approvalId)).toEqual(["approval_2"]);

  await queue.closeAll();
  expect(await second).toMatchObject({ closure: "host_closed" });
  expect(published.filter((event) => event.type === "approval.resolved").map((event) => (event.payload as { closure?: string }).closure))
    .toEqual(["session_closed", "host_closed"]);
  await expect(queue.request(request({ approvalId: "approval_3" }), new AbortController().signal)).rejects.toBeInstanceOf(HumanApprovalClosedError);
});

test("a revision closed by another host on the same database is refused and the waiter never runs", async () => {
  const first = await fixture();
  const client = attach(first.queue);
  const outcome = settle(first.queue.request(request(), new AbortController().signal));
  const card = await nextRequest(client.seen);
  const other = new SqliteEventStore(first.path);
  stores.push(other);
  await other.append({
    id: "event_other_host", type: "approval.resolved", time: 5 as TimestampMs, sessionId: root,
    payload: { approvalId: "approval_1" as never, decision: "deny", revision: 1, closure: "interrupted" },
  });
  expect(await first.queue.resolve({ rootSessionId: root, approvalId: card.approvalId, revision: 1, action: "allow_once" }))
    .toMatchObject({ status: "conflict", reason: "closed" });
  expect(await outcome).toBeInstanceOf(HumanApprovalClosedError);
  expect((await first.store.events({ type: "approval.resolved" })).map((event) => event.id)).toEqual(["event_other_host"]);
});

test("a failed write leaves the card decidable so the client can retry", async () => {
  let failNext = false;
  const { queue } = await fixture({ failPublish: () => { const fail = failNext; failNext = false; return fail; } });
  const client = attach(queue);
  const outcome = queue.request(request(), new AbortController().signal);
  const card = await nextRequest(client.seen);
  failNext = true;
  await expect(queue.resolve({ rootSessionId: root, approvalId: card.approvalId, revision: 1, action: "allow_once", idempotencyKey: "k" }))
    .rejects.toThrow("disk full");
  expect(queue.list()).toHaveLength(1);
  expect(await queue.resolve({ rootSessionId: root, approvalId: card.approvalId, revision: 1, action: "allow_once", idempotencyKey: "k" }))
    .toMatchObject({ status: "resolved" });
  expect(await outcome).toMatchObject({ status: "decided" });
});

test("malformed gate requests fail before anything is shown", async () => {
  const { queue, published } = await fixture();
  attach(queue);
  await expect(queue.request(request({ options: [] }), new AbortController().signal)).rejects.toThrow("at least one action");
  await expect(queue.request(request({ approvalId: "" }), new AbortController().signal)).rejects.toThrow("approvalId");
  const aborted = new AbortController();
  aborted.abort(new Error("already gone"));
  await expect(queue.request(request(), aborted.signal)).rejects.toThrow("already gone");
  expect(published).toEqual([]);
});

/** Observe a rejection immediately so a later assertion never races unhandled-rejection detection. */
function settle<T>(promise: Promise<T>): Promise<T | unknown> {
  return promise.then((value) => value, (error: unknown) => error);
}

test("a background (non-interactive) client never makes a card decidable", async () => {
  const { queue } = await fixture();
  const background = queue.attachClient({ interactive: false, rootSessionId: root, kind: "sdk" });
  expect(queue.hasInteractiveClient(root)).toBe(false);
  expect(await queue.request(request(), new AbortController().signal)).toEqual({ status: "unavailable", reason: NO_INTERACTIVE_APPROVAL_CLIENT_REASON });
  background.detach();
});

test("a silent remote client stops counting after its heartbeat timeout and its card closes with the reason", async () => {
  const { queue } = await fixture({ detachGraceMs: 0 });
  const client = queue.attachClient({ interactive: true, rootSessionId: root, kind: "tui", heartbeatTimeoutMs: 60 });
  const waiting = queue.request(request(), new AbortController().signal);
  // Heartbeats keep it decidable…
  for (let index = 0; index < 4; index++) { await Bun.sleep(30); expect(queue.heartbeatClient({ rootSessionId: root, clientId: client.id })).toBe(true); }
  expect(queue.hasInteractiveClient(root)).toBe(true);
  // …silence does not: the card closes as unavailable and the caller learns why.
  expect(await waiting).toEqual({ status: "unavailable", reason: NO_INTERACTIVE_APPROVAL_CLIENT_REASON });
  expect(queue.hasInteractiveClient(root)).toBe(false);
  expect(queue.heartbeatClient({ rootSessionId: root, clientId: client.id })).toBe(false);
});
