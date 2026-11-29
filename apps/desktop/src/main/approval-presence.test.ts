import { afterEach, expect, test } from "bun:test";
import type { RuntimeEvent, SessionId, ToolCallId, TurnId } from "@chili/protocol";
import { HttpRuntimeClient, RuntimeHttpError, type AttachApprovalClientRequest } from "@chili/sdk";
import { startRuntimeHttpServer, type RuntimeHttpServer, type RuntimeHttpService } from "@chili/server";
import { DeferredApprovalQueue, NO_INTERACTIVE_APPROVAL_CLIENT_REASON } from "@chili/tools";
import { DesktopApprovalPresence, type ApprovalPresenceClient } from "./approval-presence.js";

const root = "session_root" as SessionId;
const archived = "session_archived" as SessionId;
const servers: RuntimeHttpServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function runtime() {
  const events: RuntimeEvent[] = [];
  const queue = new DeferredApprovalQueue({ events: { publish: async (event) => { events.push(event); } }, detachGraceMs: 0 });
  const service = {
    async assertSessionTurnAllowed(sessionId: SessionId) {
      if (sessionId === archived) throw new RuntimeHttpError(403, "archived");
    },
  } as unknown as RuntimeHttpService;
  const server = startRuntimeHttpServer({ service, store: {} as never, approvals: queue, hostname: "127.0.0.1", port: 0, approvalPresenceHeartbeatMs: 10 });
  servers.push(server);
  return { queue, events, client: new HttpRuntimeClient({ baseUrl: server.url }) };
}

function request(approvalId: string) {
  return {
    approvalId, rootSessionId: root, rootTurnId: "turn_1" as TurnId, actorSessionId: root,
    callId: `call_${approvalId}` as ToolCallId, toolName: "bash", action: "printf ok > /outside/file",
    cwd: "/repo", background: false, grants: [{ kind: "write" as const, label: "允许写入文件 /outside/file" }],
    options: ["allow_once", "allow_session", "deny", "deny_with_feedback"] as const, planDigest: `plan_${approvalId}`,
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

test("the desktop becomes the interactive approval client, so cards wait for a decision instead of being unavailable", async () => {
  const { queue, client } = runtime();
  const presence = new DesktopApprovalPresence({ reconnectDelayMs: 10 });
  const before = await queue.request(request("before"), new AbortController().signal);
  expect(before).toEqual({ status: "unavailable", reason: NO_INTERACTIVE_APPROVAL_CLIENT_REASON });

  expect(await presence.ensure(client, root)).toBe(true);
  expect(queue.hasInteractiveClient(root)).toBe(true);
  const pending = queue.request(request("after"), new AbortController().signal);
  await until(() => queue.list({ rootSessionId: root }).length === 1);
  const resolved = await queue.resolve({ rootSessionId: root, approvalId: "after", revision: 1, action: "allow_once", idempotencyKey: "desktop_click" });
  expect(resolved.status).toBe("resolved");
  expect(await pending).toEqual({ status: "decided", decision: { action: "allow_once" } });

  presence.release(root);
  await until(() => !queue.hasInteractiveClient(root));
});

test("presence is held once per root, reattaches after the stream drops, and never retries a root the host refuses", async () => {
  const attaches: string[] = [];
  let dropFirst: (() => void) | undefined;
  const fake = {
    async attachApprovalClient(input: AttachApprovalClientRequest) {
      attaches.push(input.rootSessionId);
      if (input.rootSessionId === archived) throw new RuntimeHttpError(403, "archived");
      input.onAttached?.();
      await new Promise<void>((resolve) => {
        if (!dropFirst) dropFirst = resolve;
        input.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
  const presence = new DesktopApprovalPresence({ reconnectDelayMs: 1, attachTimeoutMs: 50 });
  expect(await presence.ensure(fake, root)).toBe(true);
  expect(await presence.ensure(fake, root)).toBe(true);
  expect(attaches).toEqual([root]);
  dropFirst?.();
  await until(() => attaches.length === 2);
  expect(presence.isAttached(root)).toBe(true);

  expect(await presence.ensure(fake, archived)).toBe(false);
  await Bun.sleep(20);
  expect(attaches.filter((id) => id === archived)).toHaveLength(1);
  expect(presence.heldRoots()).toEqual([root]);
  presence.reset();
  expect(presence.heldRoots()).toEqual([]);
});

function heartbeatClient() {
  const streams = new Map<string, AttachApprovalClientRequest>();
  const client: ApprovalPresenceClient = {
    async attachApprovalClient(input) {
      streams.set(input.rootSessionId, input);
      input.onAttached?.();
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  };
  return { client, probe: (root: string) => streams.get(root)?.checkIdle?.() };
}

test("a heartbeat releases an idle background root, preserving selection and in-flight work", async () => {
  const { client, probe } = heartbeatClient();
  const presence = new DesktopApprovalPresence();
  for (const root of ["a", "b", "c"]) await presence.ensure(client, root);
  presence.select("c");
  expect(probe("c")).toBeUndefined();
  probe("a")!();
  expect(presence.heldRoots()).toEqual(["b", "c"]);
  const stale = probe("b")!;
  await presence.withWork(client, "b", async () => {
    expect(probe("b")).toBeUndefined();
    stale();
    expect(presence.isAttached("b")).toBe(true);
  });
  stale();
  expect(presence.isAttached("b")).toBe(true);
  presence.select("b");
  probe("c")!();
  expect(presence.heldRoots()).toEqual(["b"]);
  expect(await presence.ensure({}, "d")).toBe(false);
  await presence.ensure({ ...client }, "e");
  expect(presence.heldRoots()).toEqual(["e"]);
  presence.reset();
});

test("a card arriving during an idle probe protects its root until resolved", async () => {
  const { client, probe } = heartbeatClient();
  const presence = new DesktopApprovalPresence();
  await presence.ensure(client, "a");
  const stale = probe("a")!;
  presence.observe({ id: "e1", type: "approval.requested", time: 1 as never, sessionId: "a" as never,
    payload: { approvalId: "approval_a" as never, callId: "call_a" as never, permission: "bash", patterns: [], revision: 1,
      card: { rootSessionId: "a" as never, rootTurnId: "t" as never, actorSessionId: "a" as never, toolName: "bash", action: "x", cwd: "/", background: false,
        grants: [], options: ["allow_once", "deny"], planDigest: "p" } } });
  stale();
  expect(probe("a")).toBeUndefined();
  expect(presence.isAttached("a")).toBe(true);
  presence.observe({ id: "e2", type: "approval.resolved", time: 2 as never, sessionId: "a" as never,
    payload: { approvalId: "approval_a" as never, decision: "allow_once", revision: 1 } });
  probe("a")!();
  expect(presence.heldRoots()).toEqual([]);
  presence.reset();
});
