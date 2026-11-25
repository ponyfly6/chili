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
