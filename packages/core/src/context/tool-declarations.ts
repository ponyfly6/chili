import type { MessageId, ModelToolDefinition, ModelToolDeclarations, SessionEvent, ToolDeclaration } from "@chili/protocol";
import type { EventStore } from "@chili/store";
import type { ModelStreamInput } from "../runtime.js";

type OrderEvent = Extract<SessionEvent, { type: "session.tool_order_changed" }>["payload"];
type Update = Extract<ToolDeclaration, { kind: "update" }>;

/** Replay only this compaction epoch. Older names still reserve their first-visible slots. */
export async function prepareToolDeclarations(
  store: EventStore,
  input: ModelStreamInput,
  persist: (payload: OrderEvent) => Promise<void>,
): Promise<void> {
  const { sessionId, messages } = input;
  const summaryId = messages.find((message) => message.parts.some((part) => part.type === "compaction"))?.id ?? null;
  let names: string[] | undefined;
  let baseline: Extract<ToolDeclaration, { kind: "baseline" }> | undefined;
  const updates: Update[] = [];
  let beforeEventId: string | undefined;
  const pageSize = 64;
  while (!baseline) {
    const page = await store.events({ sessionId, type: "session.tool_order_changed", tail: true, limit: pageSize,
      ...(beforeEventId ? { beforeEventId } : {}) });
    for (const event of page.toReversed()) {
      const payload = event.payload as OrderEvent;
      names ??= payload.names;
      if (payload.declaration?.kind === "baseline") {
        baseline = payload.declaration;
        break;
      }
      if (payload.declaration) updates.push(payload.declaration);
    }
    if (page.length < pageSize) break;
    beforeEventId = page[0]!.id;
  }

  const visible = new Map(input.tools.map((tool) => [tool.name, tool]));
  const order = [...new Set([...(names ?? []), ...visible.keys()])];
  input.tools = order.flatMap((name) => {
    const tool = visible.get(name);
    return tool ? [tool] : [];
  });
  const definitions = input.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  if (!baseline || baseline.summaryMessageId !== summaryId) {
    // Includes the first request made by an upgraded names-only session.
    await persist({ sessionId, names: order, declaration: { kind: "baseline", summaryMessageId: summaryId, tools: definitions } });
    input.toolDeclarations = { baseline: definitions, additions: [] };
    return;
  }

  updates.reverse();
  const latest = new Map<string, ModelToolDefinition>();
  for (const declaration of [baseline, ...updates]) {
    if (declaration.kind === "update") {
      for (const name of declaration.removed ?? []) latest.delete(name);
    }
    for (const tool of declaration.tools) latest.set(tool.name, tool);
  }
  const changed = definitions.filter((tool) => JSON.stringify(tool) !== JSON.stringify(latest.get(tool.name)));
  const removed = [...latest.keys()].filter((name) => !visible.has(name));
  if (changed.length || removed.length) {
    const update: Update = { kind: "update", afterMessageId: messages.at(-1)?.id ?? null, tools: changed,
      ...(removed.length ? { removed } : {}) };
    await persist({ sessionId, names: order, declaration: update });
    updates.push(update);
  }
  const additions = updates.filter((item) => item.tools.length > 0);
  input.toolDeclarations = { baseline: baseline.tools, additions: await positionAdditions(store, input, additions) };
}

async function positionAdditions(
  store: EventStore,
  { sessionId, messages }: ModelStreamInput,
  additions: Update[],
): Promise<ModelToolDeclarations["additions"]> {
  const positions = new Map<MessageId | null, number>([[null, 0]]);
  messages.forEach((message, index) => positions.set(message.id, index + 1));
  if (additions.some(({ afterMessageId }) => !positions.has(afterMessageId))) {
    // Unanswered cancelled prompts can disappear from model history. Keep their
    // declarations in the gap between the same surviving neighbours.
    let position = messages[0]?.parts.some((part) => part.type === "compaction") ? 1 : 0;
    for (const message of await store.messages(sessionId)) {
      position = Math.max(positions.get(message.id) ?? 0, position);
      if (!positions.has(message.id)) positions.set(message.id, position);
    }
  }
  return additions.map(({ afterMessageId, tools }) => {
    const messageIndex = positions.get(afterMessageId);
    if (messageIndex === undefined) throw new Error(`Missing tool declaration anchor: ${afterMessageId}`);
    return { messageIndex, tools };
  });
}
