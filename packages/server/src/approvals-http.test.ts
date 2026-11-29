import { expect, test } from "bun:test";
import type { AgentPath, ApprovalCard, ApprovalDecisionAction, RuntimeEvent, SessionId, TimestampMs, ToolCallId, TurnId } from "@chili/protocol";
import { RuntimeSessionAccessError } from "@chili/core";
import { HttpRuntimeClient } from "@chili/sdk";
import { ObservableEventStore, SqliteEventStore } from "@chili/store";
import type { RuntimeApprovalController, RuntimeApprovalControllerResult } from "./approvals-http.js";
import { createRuntimeHttpHandler, startRuntimeHttpServer, type RuntimeHttpService } from "./runtime-http.js";

const root = "session_root" as SessionId;
const child = "session_child" as SessionId;
const card: ApprovalCard = {
  rootSessionId: root,
  rootTurnId: "turn_root" as TurnId,
  actorSessionId: child,
  toolName: "bash",
  action: "curl http://localhost:3000",
  cwd: "/repo",
  background: false,
  grants: [{ kind: "loopback", label: "connect localhost:3000/tcp" }],
  options: ["allow_once", "allow_session", "deny", "deny_with_feedback"],
  planDigest: "plan_1",
};

class FakeController implements RuntimeApprovalController {
  readonly calls: Array<Parameters<RuntimeApprovalController["resolve"]>[0]> = [];
  readonly attached: string[] = [];
  readonly detached: string[] = [];
  next: RuntimeApprovalControllerResult = { status: "not_found", approvalId: "", message: "missing" };
  async resolve(input: Parameters<RuntimeApprovalController["resolve"]>[0]): Promise<RuntimeApprovalControllerResult> {
    this.calls.push(input);
    return this.next;
  }
  attachClient(registration: { rootSessionId: SessionId; kind?: string }) {
    const id = `client_${this.attached.length + 1}`;
    this.attached.push(`${registration.rootSessionId}:${registration.kind}`);
    return { id, detach: () => { this.detached.push(id); } };
  }
}

async function setup(options: { denyAccess?: boolean; withController?: boolean } = {}) {
  const sqlite = new SqliteEventStore(":memory:");
  const store = new ObservableEventStore(sqlite);
  await store.appendMany(seed());
  const controller = new FakeController();
  const turnChecks: SessionId[] = [];
  const service = {
    async assertSessionTurnAllowed(sessionId: SessionId) {
      turnChecks.push(sessionId);
      if (options.denyAccess || sessionId === child) throw new RuntimeSessionAccessError(sessionId);
    },
  } as unknown as RuntimeHttpService;
  const handler = createRuntimeHttpHandler({ service, store, ...(options.withController === false ? {} : { approvals: controller }) });
  const post = (path: string, body: unknown) => handler(new Request(`http://runtime.test${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  return { sqlite, store, controller, handler, post, turnChecks, close: () => sqlite.close() };
}

function seed(): RuntimeEvent[] {
  return [
    { id: "e1", type: "session.created", time: 1 as TimestampMs, sessionId: root, payload: { sessionId: root, cwd: "/repo" } },
    { id: "e2", type: "session.created", time: 1 as TimestampMs, sessionId: child,
      payload: { sessionId: child, cwd: "/repo", agent: { parentSessionId: root, name: "t", path: "/root/t" as AgentPath, policy: {} } } },
    { id: "e3", type: "approval.requested", time: 2 as TimestampMs, sessionId: child,
      payload: { approvalId: "approval_1" as never, callId: "call_1" as ToolCallId, permission: "bash", patterns: [], revision: 1, card } },
    { id: "e4", type: "approval.requested", time: 2 as TimestampMs, sessionId: root,
      payload: { approvalId: "approval_legacy" as never, permission: "bash", patterns: ["pwd"] } },
  ];
}

const resolvePath = "/sessions/session_root/approvals/approval_1/resolve";

test("resolve maps queue outcomes to HTTP statuses and returns the decided record", async () => {
  const { controller, post, turnChecks, close } = await setup();
  try {
    const cases: Array<[RuntimeApprovalControllerResult, number, string | undefined]> = [
      [{ status: "resolved", approvalId: "approval_1", decision: { action: "allow_session" }, revision: 2 }, 200, undefined],
      [{ status: "invalid", approvalId: "approval_1", message: "not offered" }, 400, "approval_invalid"],
      [{ status: "forbidden", approvalId: "approval_1", message: "other conversation" }, 403, "approval_forbidden"],
      [{ status: "conflict", approvalId: "approval_1", reason: "already_resolved", message: "taken", revision: 2 }, 409, "approval_already_resolved"],
    ];
    for (const [result, status, code] of cases) {
      controller.next = result;
      const response = await post(resolvePath, { action: "allow_session", revision: 1, idempotencyKey: "click" });
      expect(response.status).toBe(status);
      const body = await response.json() as Record<string, unknown>;
      if (code) expect(body).toMatchObject({ error: { code } });
      else expect(body).toEqual({ approvalId: "approval_1", status: "resolved", decision: "allow_session", revision: 2 });
    }
    expect(controller.calls.at(-1)).toEqual({ rootSessionId: root, approvalId: "approval_1", action: "allow_session", revision: 1, idempotencyKey: "click" });
    expect(turnChecks.every((sessionId) => sessionId === root)).toBe(true);
  } finally { close(); }
});

test("resolve validates the body before reaching the queue and requires write access to the root", async () => {
  const { controller, post, close } = await setup();
  try {
    for (const body of [
      { action: "allow_once" },
      { action: "approve", revision: 1 },
      { action: "deny_with_feedback", revision: 1 },
      { action: "deny_with_feedback", revision: 1, feedback: "   " },
      { action: "deny", revision: 1, scope: "always" },
    ]) {
      expect((await post(resolvePath, body)).status).toBe(400);
    }
    // A sub-agent session cannot stand in for its root conversation.
    expect((await post("/sessions/session_child/approvals/approval_1/resolve", { action: "allow_once", revision: 1 })).status).toBe(403);
    expect(controller.calls).toEqual([]);
  } finally { close(); }
  const denied = await setup({ denyAccess: true });
  try {
    expect((await denied.post(resolvePath, { action: "allow_once", revision: 1 })).status).toBe(403);
    expect(denied.controller.calls).toEqual([]);
  } finally { denied.close(); }
  const unconfigured = await setup({ withController: false });
  try {
    expect((await unconfigured.post(resolvePath, { action: "allow_once", revision: 1 })).status).toBe(501);
  } finally { unconfigured.close(); }
});

test("without a live waiter, durable state answers idempotent replays, closed and orphaned approvals", async () => {
  const { sqlite, controller, post, close } = await setup();
  try {
    controller.next = { status: "not_found", approvalId: "approval_1", message: "not pending on this host" };
    let response = await post(resolvePath, { action: "allow_once", revision: 1, idempotencyKey: "k1" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "approval_orphaned" } });

    await sqlite.append({ id: "e5", type: "approval.resolved", time: 3 as TimestampMs, sessionId: child,
      payload: { approvalId: "approval_1" as never, decision: "allow_once", revision: 1, requestKey: "k1" } });
    response = await post(resolvePath, { action: "allow_once", revision: 1, idempotencyKey: "k1" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ approvalId: "approval_1", status: "replayed", decision: "allow_once", revision: 2 });
    response = await post(resolvePath, { action: "deny", revision: 1, idempotencyKey: "k2" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "approval_closed", revision: 2 } });

    response = await post("/sessions/session_root/approvals/approval_unknown/resolve", { action: "deny", revision: 1 });
    expect(response.status).toBe(404);
  } finally { close(); }
});

test("pending approvals of a root include sub-agent cards with revision; malformed cards are withheld", async () => {
  const { handler, sqlite, close } = await setup();
  try {
    let response = await handler(new Request("http://runtime.test/approvals?sessionId=session_root"));
    const rows = await response.json() as Array<Record<string, unknown>>;
    expect(rows.map((row) => [row.id, row.revision, row.rootSessionId, row.actorSessionId]).sort()).toEqual([
      ["approval_1", 1, root, child],
      ["approval_legacy", undefined, undefined, undefined],
    ]);
    expect(rows.find((row) => row.id === "approval_1")?.card).toEqual(card);

    await sqlite.append({ id: "e6", type: "approval.requested", time: 3 as TimestampMs, sessionId: root,
      payload: { approvalId: "approval_bad" as never, permission: "bash", patterns: [], revision: 1, card: { ...card, actorSessionId: root } } });
    (sqlite as unknown as { db: { query(sql: string): { run(...args: unknown[]): unknown } } }).db
      .query("update approvals set card_json = ? where id = ?").run(JSON.stringify({ ...card, options: [] }), "approval_bad");
    response = await handler(new Request("http://runtime.test/approvals?sessionId=session_root&window=bounded"));
    const window = await response.json() as { approvals: Array<{ id: string }>; truncated: boolean };
    expect(window.approvals.map((row) => row.id).sort()).toEqual(["approval_1", "approval_legacy"]);
    expect(window.truncated).toBe(true);
  } finally { close(); }
});

test("an SDK presence stream registers an interactive client until the connection closes", async () => {
  const { store, controller, sqlite } = await setup();
  const service = { async assertSessionTurnAllowed(sessionId: SessionId) { if (sessionId === child) throw new RuntimeSessionAccessError(sessionId); } } as unknown as RuntimeHttpService;
  const server = startRuntimeHttpServer({ service, store, approvals: controller, hostname: "127.0.0.1", port: 0, approvalPresenceHeartbeatMs: 10 });
  try {
    const client = new HttpRuntimeClient({ baseUrl: server.url });
    const abort = new AbortController();
    let attached = false;
    const holding = client.attachApprovalClient({ interactive: true, rootSessionId: root, kind: "tui", signal: abort.signal, onAttached: () => { attached = true; } });
    for (let attempt = 0; attempt < 200 && !attached; attempt++) await Bun.sleep(5);
    expect(attached).toBe(true);
    expect(controller.attached).toEqual(["session_root:tui"]);
    await Bun.sleep(30); // heartbeats keep the presence open
    expect(controller.detached).toEqual([]);
    abort.abort();
    await holding;
    for (let attempt = 0; attempt < 200 && controller.detached.length === 0; attempt++) await Bun.sleep(5);
    expect(controller.detached).toEqual(["client_1"]);

    await expect(client.attachApprovalClient({ interactive: true, rootSessionId: child, kind: "tui", signal: new AbortController().signal })).rejects.toMatchObject({ status: 403 });
    expect(controller.attached).toHaveLength(1);
  } finally {
    await server.close();
    sqlite.close();
  }
});

test("presence needs an interactive declaration, and live clients prove themselves with heartbeats", async () => {
  const { store, sqlite } = await setup();
  const { DeferredApprovalQueue } = await import("@chili/tools");
  const queue = new DeferredApprovalQueue({ events: { publish: async () => undefined }, detachGraceMs: 0 });
  const service = { async assertSessionTurnAllowed() {} } as unknown as RuntimeHttpService;
  const server = startRuntimeHttpServer({ service, store, approvals: queue, hostname: "127.0.0.1", port: 0, approvalClientTimeoutMs: 90 });
  try {
    // A background connection without the declaration is refused and never counts.
    const background = await fetch(`${server.url}/sessions/${root}/approvals/attach?kind=sdk`);
    expect(background.status).toBe(400);
    expect(queue.hasInteractiveClient(root)).toBe(false);
    const posts: string[] = [];
    const client = new HttpRuntimeClient({ baseUrl: server.url, fetch: ((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") posts.push(String(input));
      return fetch(input, init);
    }) as typeof fetch });
    const abort = new AbortController();
    let attached = false;
    const holding = client.attachApprovalClient({ interactive: true, rootSessionId: root, kind: "tui", signal: abort.signal, onAttached: () => { attached = true; } });
    for (let attempt = 0; attempt < 200 && !attached; attempt++) await Bun.sleep(5);
    // The SDK sends heartbeats faster than the timeout, so the client stays interactive well past it.
    await Bun.sleep(250);
    expect(queue.hasInteractiveClient(root)).toBe(true);
    expect(posts.some((url) => /\/approvals\/clients\/[^/]+\/heartbeat$/u.test(url))).toBe(true);
    abort.abort();
    await holding;
    // A heartbeat for a client that is gone tells it to attach again.
    expect((await fetch(`${server.url}/sessions/${root}/approvals/clients/approval_client_gone/heartbeat`, { method: "POST" })).status).toBe(404);
  } finally {
    await server.close();
    sqlite.close();
  }
});

// Keep the action union exhaustive for the HTTP surface.
const _actions: readonly ApprovalDecisionAction[] = card.options;
void _actions;

test("the SDK asks for idle on a background heartbeat and the Host checks child cards and leases", async () => {
  const { store, sqlite, close } = await setup();
  const service = { async assertSessionTurnAllowed() {} } as unknown as RuntimeHttpService;
  const approvals = Object.assign(new FakeController(), { heartbeatClient: () => true });
  const handler = createRuntimeHttpHandler({ service, store, approvals, approvalClientTimeoutMs: 60 });
  const client = new HttpRuntimeClient({ baseUrl: "http://runtime.test",
    fetch: ((input, init) => handler(new Request(input, init))) as typeof fetch });
  const abort = new AbortController();
  let probes = 0;
  let idle = false;
  const hold = client.attachApprovalClient({ interactive: true, rootSessionId: root, kind: "desktop", signal: abort.signal,
    checkIdle: () => { probes++; return () => { idle = true; abort.abort(); }; } });
  try {
    while (probes < 2) await Bun.sleep(5);
    expect(idle).toBe(false);
    expect(sqlite.claimSessionRun({ sessionId: child, sessionAccess: "child", claimId: "child_run", time: Date.now(), leaseDurationMs: 10_000 }).status).toBe("claimed");
    await store.append({ id: "resolved_child", sessionId: child, type: "approval.resolved", time: 3 as TimestampMs,
      payload: { approvalId: "approval_1" as never, decision: "deny", revision: 1 } });
    await Bun.sleep(60);
    expect(idle).toBe(false);
    sqlite.releaseSessionRun({ sessionId: child, claimId: "child_run" });
    await hold;
    expect(idle).toBe(true);
    expect(approvals.detached).toHaveLength(1);
  } finally { abort.abort(); await hold; close(); }
});
