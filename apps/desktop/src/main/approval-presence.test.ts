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

test("a bounded number of roots stay attached and clients without approvals are skipped", async () => {
  const live = new Set<string>();
  const fake = {
    async attachApprovalClient(input: AttachApprovalClientRequest) {
      live.add(input.rootSessionId);
      input.onAttached?.();
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      live.delete(input.rootSessionId);
    },
  };
  const presence = new DesktopApprovalPresence({ maxRoots: 2 });
  await presence.ensure(fake, "a");
  await presence.ensure(fake, "b");
  await presence.ensure(fake, "a");
  await presence.ensure(fake, "c");
  await until(() => !live.has("b"));
  expect(presence.heldRoots()).toEqual(["a", "c"]);
  expect(await presence.ensure({}, "d")).toBe(false);
  // A new sidecar client replaces every connection held through the old one.
  await presence.ensure({ ...fake }, "e");
  await until(() => live.size === 1 && live.has("e"));
  presence.reset();
});

test("a root with a pending card is never evicted, even when it is the least recently used", async () => {
  const live = new Set<string>();
  const fake: ApprovalPresenceClient = {
    async attachApprovalClient(input) {
      live.add(input.rootSessionId);
      input.onAttached?.();
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      live.delete(input.rootSessionId);
    },
  };
  const presence = new DesktopApprovalPresence({ maxRoots: 2 });
  await presence.ensure(fake, "a");
  presence.observe({ id: "e1", type: "approval.requested", time: 1 as never, sessionId: "a" as never,
    payload: { approvalId: "approval_a" as never, callId: "call_a" as never, permission: "bash", patterns: [], revision: 1,
      card: { rootSessionId: "a" as never, rootTurnId: "t" as never, actorSessionId: "a" as never, toolName: "bash", action: "x", cwd: "/", background: false,
        grants: [], options: ["allow_once", "deny"], planDigest: "p" } } });
  await presence.ensure(fake, "b");
  await presence.ensure(fake, "c");
  // "a" is the oldest but has a card waiting for the person: "b" goes instead.
  await until(() => !live.has("b"));
  expect(presence.heldRoots().sort()).toEqual(["a", "c"]);
  expect(live.has("a")).toBe(true);
  // Once decided, "a" may be evicted like any other root.
  presence.observe({ id: "e2", type: "approval.resolved", time: 2 as never, sessionId: "a" as never,
    payload: { approvalId: "approval_a" as never, decision: "allow_once", revision: 1 } });
  await presence.ensure(fake, "d");
  await until(() => !live.has("a"));
  expect(presence.heldRoots().sort()).toEqual(["c", "d"]);
  presence.reset();
});
