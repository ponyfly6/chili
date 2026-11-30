import { expect, test } from "bun:test";
import type { RuntimeEvent, SessionId } from "@chili/protocol";
import { SqliteEventStore, ObservableEventStore } from "@chili/store";
import { HttpRuntimeClient } from "@chili/sdk";
import { createRuntimeHttpHandler, type RuntimeHttpService } from "./runtime-http.js";

test("HTTP history reads the requested descendant only and rejects unrelated sessions", async () => {
  const store = new SqliteEventStore(":memory:");
  const append = async (id: string, sessionId: string, type: string, payload: unknown) => store.append({ id, sessionId, type, payload, time: 1 } as RuntimeEvent);
  try {
    await append("root_created", "root", "session.created", { sessionId: "root", cwd: "/repo" });
    await append("child_created", "child", "session.created", { sessionId: "child", cwd: "/repo", agent: { parentSessionId: "root", name: "child", path: "/root/child", policy: {} } });
    await append("other_created", "other", "session.created", { sessionId: "other", cwd: "/other" });
    for (const sessionId of ["root", "child", "other"]) {
      await append(`message_${sessionId}`, sessionId, "message.created", { messageId: `m_${sessionId}`, role: "assistant" });
      await append(`part_${sessionId}`, sessionId, "message.part_added", { messageId: `m_${sessionId}`, part: { id: `p_${sessionId}`, messageId: `m_${sessionId}`, sessionId, type: "text", text: sessionId } });
    }
    const reads: string[] = [];
    const handler = createRuntimeHttpHandler({ store: new ObservableEventStore(store), service: { async assertSessionReadAllowed(id) { reads.push(id); if (id !== "root") throw new Error("root required"); } } as RuntimeHttpService });
    const client = new HttpRuntimeClient({ baseUrl: "http://test", fetch: (async (input, init) => handler(new Request(input, init))) as typeof fetch });
    const root = "root" as SessionId;
    expect((await client.conversationPage({ sessionId: root })).messages[0]?.parts[0]?.text).toBe("root");
    expect((await client.conversationPage({ sessionId: root, targetSessionId: "child" })).messages[0]?.parts[0]?.text).toBe("child");
    expect((await client.historyContent({ sessionId: root, targetSessionId: "child", kind: "part", id: "p_child", field: "text" })).text).toBe("child");
    await expect(client.conversationPage({ sessionId: root, targetSessionId: "other" })).rejects.toThrow();
    await expect(client.historyContent({ sessionId: root, targetSessionId: "child", kind: "part", id: "p_other", field: "text" })).rejects.toThrow();
    expect(await client.conversationOutline({ sessionId: root, targetSessionId: "child" })).toEqual({
      sessionId: "child", turns: [{ id: "m_child", messageId: "m_child", createdAt: 1, prompt: "", reply: "child" }],
    });
    expect((await client.conversationOutline({ sessionId: root })).turns[0]?.messageId).toBe("m_root");
    expect((await handler(new Request("http://test/sessions/root/outline?targetSessionId=other"))).status).toBe(403);
    expect((await handler(new Request("http://test/sessions/root/outline?limit=1"))).status).toBe(400);
    expect((await handler(new Request("http://test/sessions/root/history?throughMessageId=m_child"))).status).toBe(404);
    await append("next", "child", "message.created", { messageId: "second_child", role: "assistant" });
    const jump = await client.conversationPage({ sessionId: root, targetSessionId: "child", throughMessageId: "second_child", limit: 1 });
    expect(jump.messages.map((message) => message.id)).toEqual(["m_child", "second_child"]);
    expect(new Set(reads)).toEqual(new Set(["root"]));
    const controls = await client.eventSnapshot({ sessionId: root, controlsOnly: true });
    expect(controls.events.some((event) => event.type.startsWith("message."))).toBe(false);
    for (const query of ["throughMessageId=", "limit=0", "limit=51", "partOffset=-1", "kind=tool&id=x&field=bogus", "unknown=1"]) {
      const response = await handler(new Request(`http://test/sessions/root/history?${query}`));
      expect(response.ok).toBe(false);
    }
  } finally { store.close(); }
});

test("HTTP session creation forwards the desktop renderer and rejects unsupported values", async () => {
  const store = new SqliteEventStore(":memory:");
  const created: unknown[] = [];
  const service = {
    async createSession(input) { created.push(input); return { sessionId: "new" as SessionId }; },
  } as RuntimeHttpService;
  const handler = createRuntimeHttpHandler({ store: new ObservableEventStore(store), service });
  const client = new HttpRuntimeClient({ baseUrl: "http://test", fetch: (async (url, init) => handler(new Request(url, init))) as typeof fetch });
  try {
    await client.createSession({ renderer: "desktop" });
    await client.createSession();
    const bad = await handler(new Request("http://test/sessions", { method: "POST", body: JSON.stringify({ renderer: "typo" }) }));
    expect(bad.status).toBe(400);
    expect(created).toEqual([{ renderer: "desktop" }, {}]);
  } finally { store.close(); }
});
