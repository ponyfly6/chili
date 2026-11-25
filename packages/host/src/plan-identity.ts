import type { RuntimeEvent, SessionId, TurnId } from "@chili/protocol";
import type { EventStore, SessionInputStore } from "@chili/store";
import type { ExecutionPlanIdentityFacts } from "@chili/tools";

const HUMAN_MESSAGE_SCAN = 64;

/**
 * Host-resolved plan identity (design §2 `identity`): the root session, the
 * root session's current human input (`rootTurnId`) shared by nested calls
 * and sub-agents, and the delegation chain from the root to the actor.
 */
export function createPlanIdentityResolver(store: EventStore & Partial<SessionInputStore>) {
  return async (input: { sessionId: SessionId; turnId: TurnId }): Promise<ExecutionPlanIdentityFacts> => {
    const sessions = new Map((await store.sessions()).map((session) => [session.id, session]));
    const chain: SessionId[] = [];
    let current: SessionId | undefined = input.sessionId;
    while (current) {
      if (chain.includes(current)) throw new Error(`Agent ancestry contains a cycle: ${current}`);
      chain.unshift(current);
      current = sessions.get(current)?.agent?.parentSessionId;
    }
    const rootSessionId = chain[0] ?? input.sessionId;
    const actor = sessions.get(input.sessionId)?.agent;
    const rootTurnId = await latestHumanTurn(store, rootSessionId)
      ?? (rootSessionId === input.sessionId ? input.turnId : `turn_unattributed_${rootSessionId}` as TurnId);
    return {
      rootSessionId,
      rootTurnId,
      delegationChain: chain,
      ...(actor ? { actorLabel: `${actor.name} (${actor.path})` } : {}),
    };
  };
}

async function latestHumanTurn(store: EventStore & Partial<SessionInputStore>, rootSessionId: SessionId): Promise<TurnId | undefined> {
  const created = await store.events({ sessionId: rootSessionId, type: "message.created", tail: true, limit: HUMAN_MESSAGE_SCAN, maxBytes: 256_000 });
  for (const event of created.toReversed()) {
    if (event.type !== "message.created") continue;
    const payload = (event as Extract<RuntimeEvent, { type: "message.created" }>).payload;
    if (payload.role !== "user" || payload.notice) continue;
    const source = store.sessionInputForMessage?.(rootSessionId, payload.messageId)?.source;
    if (source !== undefined && (source.startsWith("agent:") || source.startsWith("notice:"))) continue;
    return payload.turnId ?? payload.messageId as unknown as TurnId;
  }
  return undefined;
}
