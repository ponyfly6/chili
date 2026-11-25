import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { timestampNow, type MessageId, type RuntimeEvent, type SessionId, type TurnId } from "@chili/protocol";
import { SqliteEventStore } from "@chili/store";
import { createPlanIdentityResolver } from "./plan-identity.js";

test("plans name the root session, its latest human turn and the delegation chain of a sub-agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-plan-identity-"));
  const store = new SqliteEventStore(join(root, "chili.sqlite"));
  try {
    const event = (sessionId: string, type: RuntimeEvent["type"], payload: unknown) => store.append({
      id: crypto.randomUUID(), type, sessionId: sessionId as SessionId, time: timestampNow(), payload } as RuntimeEvent);
    await event("session_root", "session.created", { sessionId: "session_root", cwd: root });
    await event("session_child", "session.created", { sessionId: "session_child", cwd: root,
      agent: { parentSessionId: "session_root", name: "reader", path: "/root/reader", policy: {} } });
    await event("session_root", "message.created", { messageId: "message_1" as MessageId, role: "user", turnId: "turn_1" as TurnId });
    await event("session_root", "message.created", { messageId: "message_2" as MessageId, role: "assistant", turnId: "turn_1" as TurnId });
    await event("session_root", "message.created", { messageId: "message_3" as MessageId, role: "user", turnId: "turn_2" as TurnId });
    const resolve = createPlanIdentityResolver(store);
    expect(await resolve({ sessionId: "session_child" as SessionId, turnId: "turn_child" as TurnId })).toEqual({
      rootSessionId: "session_root" as SessionId, rootTurnId: "turn_2" as TurnId,
      delegationChain: ["session_root" as SessionId, "session_child" as SessionId], actorLabel: "reader (/root/reader)",
    });
    expect(await resolve({ sessionId: "session_root" as SessionId, turnId: "turn_x" as TurnId })).toMatchObject({ rootTurnId: "turn_2", delegationChain: ["session_root"] });
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("a long root turn and its sub-agents keep one durable root turn, with explicit inheritance and an acceptance-time fallback", async () => {
  const root = "session_root" as SessionId;
  const child = "agent_child" as SessionId;
  const events: RuntimeEvent[] = [];
  let time = 1_000;
  const created = (messageId: string, role: "user" | "assistant", turnId: string) => events.push({ id: `event_${events.length.toString().padStart(6, "0")}`,
    type: "message.created", sessionId: root, time: time++, payload: { messageId: messageId as MessageId, role, turnId: turnId as TurnId } } as RuntimeEvent);
  created("human_1", "user", "turn_1");
  for (let index = 0; index < 600; index++) created(`assistant_${index}`, "assistant", "turn_1");
  const acceptedDuringTurn1 = time++;
  created("human_2", "user", "turn_2");
  const store = {
    async sessions() { return [{ id: root, status: "active" }, { id: child, status: "active", agent: { parentSessionId: root, name: "reader", path: "/root/reader", policy: {} } }]; },
    async events(query: { beforeEventId?: string; limit?: number }) {
      const before = query.beforeEventId ? events.findIndex((event) => event.id === query.beforeEventId) : events.length;
      return events.slice(Math.max(0, before - (query.limit ?? 50)), before);
    },
    sessionInputQueue(sessionId: SessionId) {
      return { sessionId, paused: false, revision: 1, pendingCount: 0, interruptedCount: 0,
        items: sessionId === child ? [{ inputId: "input_child", submissionId: "spawn_x", state: "claimed", acceptedAt: acceptedDuringTurn1 }] : [] };
    },
    sessionInputById() { return undefined; },
    sessionInputForMessage() { return undefined; },
  };
  // The root's latest human turn is found far beyond the old 64-message window.
  expect((await createPlanIdentityResolver(store as never)({ sessionId: root, turnId: "turn_continuation" as TurnId })).rootTurnId).toBe("turn_2" as TurnId);
  // A child inherits the delegating call's root turn explicitly …
  const inherited = createPlanIdentityResolver(store as never, { inheritedRootTurn: (sessionId, submissionId) =>
    sessionId === child && submissionId === "spawn_x" ? "turn_1" as TurnId : undefined });
  expect((await inherited({ sessionId: child, turnId: "turn_c" as TurnId })).rootTurnId).toBe("turn_1" as TurnId);
  // … and without the in-memory link (after a restart) uses the root turn current when its input was accepted.
  expect((await createPlanIdentityResolver(store as never)({ sessionId: child, turnId: "turn_c" as TurnId })).rootTurnId).toBe("turn_1" as TurnId);
});
