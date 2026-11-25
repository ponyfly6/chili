import type { EventEnvelope, RuntimeEvent, SessionId, TurnId } from "@chili/protocol";
import type { EventStore, SessionInputStore } from "@chili/store";
import { intersectToolAccessPolicies, type ExecutionDelegation, type ExecutionPlanIdentityFacts } from "@chili/tools";

const PAGE = 256;
const MAX_PAGES = 400;

export interface PlanIdentityResolverOptions {
  nextCallSeq?: (root: SessionId) => number;
  /**
   * The root turn a delegating call ran in, keyed by the child input submission
   * it created (`PermissionCoordinator.inheritedRootTurn`). This is how a
   * sub-agent explicitly inherits its parent's `rootTurnId`.
   */
  inheritedRootTurn?: (sessionId: SessionId, submissionId: string) => TurnId | undefined;
}

/**
 * Host-resolved plan identity (design §2 `identity`): the root session, the
 * root's current human turn shared by nested calls and sub-agents, and the
 * delegation chain from the root to the actor. Turns come from durable state
 * (the claimed input, persisted messages), never from a sliding window.
 */
export function createPlanIdentityResolver(store: EventStore & Partial<SessionInputStore>, options: PlanIdentityResolverOptions = {}) {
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
    const rootTurnId = rootSessionId === input.sessionId
      ? await rootActorTurn(store, rootSessionId) ?? input.turnId
      : await inheritedTurn(store, options, chain) ?? `turn_unattributed_${rootSessionId}` as TurnId;
    return {
      rootSessionId,
      rootTurnId,
      ...(options.nextCallSeq ? { callSeq: options.nextCallSeq(rootSessionId) } : {}),
      delegationChain: chain,
      ...(actor ? { actorLabel: `${actor.name} (${actor.path})` } : {}),
    };
  };
}

/** The effective delegation caps `D` of a session: the intersection of every ancestor agent's policy. */
export async function resolveSessionDelegation(store: Pick<EventStore, "sessions">, sessionId: SessionId): Promise<ExecutionDelegation> {
  const sessions = new Map((await store.sessions()).map((session) => [session.id, session]));
  const policies = [];
  const seen = new Set<SessionId>();
  for (let current: SessionId | undefined = sessionId; current && !seen.has(current); current = sessions.get(current)?.agent?.parentSessionId) {
    seen.add(current);
    const policy = sessions.get(current)?.agent?.policy;
    if (policy) policies.push(policy);
  }
  return intersectToolAccessPolicies(policies);
}

/** The root's claimed human input is its current turn; automatic notice runs continue the latest human turn. */
async function rootActorTurn(store: EventStore & Partial<SessionInputStore>, root: SessionId): Promise<TurnId | undefined> {
  const claimed = store.sessionInputQueue?.(root).items.find((item) => item.state === "claimed" && !item.parentInputId);
  if (claimed?.turnId && isHumanSource(store.sessionInputById?.(root, claimed.inputId)?.source)) return claimed.turnId;
  return latestHumanTurn(store, root);
}

/**
 * A child inherits the root turn of the call that delivered its current input,
 * walking up through intermediate agents. After a Host restart the in-memory
 * link is gone; the root's human turn at the input's acceptance time is used.
 */
async function inheritedTurn(store: EventStore & Partial<SessionInputStore>, options: PlanIdentityResolverOptions, chain: readonly SessionId[]): Promise<TurnId | undefined> {
  const root = chain[0]!;
  let acceptedAt: number | undefined;
  for (let index = chain.length - 1; index > 0; index--) {
    const session = chain[index]!;
    const claimed = store.sessionInputQueue?.(session).items.find((item) => item.state === "claimed" && !item.parentInputId);
    if (!claimed) continue;
    const inherited = options.inheritedRootTurn?.(session, claimed.submissionId);
    if (inherited) return inherited;
    acceptedAt ??= claimed.acceptedAt;
  }
  return latestHumanTurn(store, root, acceptedAt);
}

/** Pages backwards through the root's durable messages until a human input is found. */
async function latestHumanTurn(store: EventStore & Partial<SessionInputStore>, root: SessionId, notAfter?: number): Promise<TurnId | undefined> {
  let before: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const created: EventEnvelope[] = await store.events({ sessionId: root, type: "message.created", tail: true, limit: PAGE, maxBytes: 512_000,
      ...(before ? { beforeEventId: before } : {}) });
    if (!created.length) return undefined;
    for (const event of created.toReversed()) {
      if (event.type !== "message.created" || (notAfter !== undefined && event.time > notAfter)) continue;
      const payload = (event as Extract<RuntimeEvent, { type: "message.created" }>).payload;
      if (payload.role !== "user" || payload.notice) continue;
      const source = store.sessionInputForMessage?.(root, payload.messageId)?.source;
      if (!isHumanSource(source)) continue;
      return payload.turnId ?? payload.messageId as unknown as TurnId;
    }
    if (created.length < PAGE) return undefined;
    before = created[0]!.id;
  }
  return undefined;
}

function isHumanSource(source: string | undefined): boolean {
  return source === undefined || (!source.startsWith("agent:") && !source.startsWith("notice:"));
}
