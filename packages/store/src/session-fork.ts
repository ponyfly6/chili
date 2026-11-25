import type { MessagePart, RuntimeEvent, SessionId } from "@chili/protocol";

// Only replay events that contribute to conversation history or its context.
// Request audits can contain the entire prefix. Replaying them would also
// associate requests with a session that never sent them.
export const FORK_HISTORY_TYPES = [
  "message.created", "message.part_added", "message.part_committed", "message.part_delta",
  "tool.call_started", "tool.call_updated", "tool.call_finished",
  "turn.started", "turn.completed", "turn.compaction_completed",
  "session.status_changed", "session.tools_loaded", "session.tool_order_changed",
  "session.identity_bound",
] as const satisfies readonly RuntimeEvent["type"][];

export type ForkHistoryEvent = Extract<RuntimeEvent, { type: typeof FORK_HISTORY_TYPES[number] }>;

export class ForkIdentities {
  private readonly ids = new Map<string, string>();

  constructor(readonly sessionId: SessionId) {}

  remap<T extends string>(kind: "msg" | "turn" | "part" | "call" | "input" | "submission", old: T): T {
    const key = `${kind}:${old}`;
    let id = this.ids.get(key);
    if (!id) {
      id = `${kind}_${crypto.randomUUID()}`;
      this.ids.set(key, id);
    }
    return id as T;
  }

  // The caller decoded a private copy of this payload from the source event.
  // Rewrite only Chili identity fields. Tool arguments, results, and provider
  // reasoning/signatures are opaque and can themselves contain ID-like keys.
  historyEvent(event: ForkHistoryEvent): RuntimeEvent {
    const payload = event.payload;
    if ("sessionId" in payload) payload.sessionId = this.sessionId;
    if ("turnId" in payload && payload.turnId) payload.turnId = this.remap("turn", payload.turnId);
    if ("messageId" in payload) payload.messageId = this.remap("msg", payload.messageId);
    if ("boundaryMessageId" in payload) payload.boundaryMessageId = this.remap("msg", payload.boundaryMessageId);
    if ("callId" in payload) payload.callId = this.remap("call", payload.callId);
    if ("parentCallId" in payload && payload.parentCallId) payload.parentCallId = this.remap("call", payload.parentCallId);
    if ("partId" in payload) payload.partId = this.remap("part", payload.partId);
    if ("part" in payload) this.remapPart(payload.part);
    return { ...event, id: crypto.randomUUID(), sessionId: this.sessionId };
  }

  private remapPart(part: MessagePart): void {
    part.sessionId = this.sessionId;
    part.messageId = this.remap("msg", part.messageId);
    part.id = this.remap("part", part.id);
    if (part.type === "tool_call" || part.type === "tool_result") {
      part.providerCallId ??= part.callId; // Legacy histories used the provider's ID as their primary key.
      part.callId = this.remap("call", part.callId);
    }
    if (part.type === "compaction") {
      part.boundaryMessageId = this.remap("msg", part.boundaryMessageId);
      if (part.sourceMessageIds) part.sourceMessageIds = part.sourceMessageIds.map((id) => this.remap("msg", id));
    }
  }
}
