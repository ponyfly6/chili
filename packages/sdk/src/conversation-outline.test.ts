import { expect, test } from "bun:test";
import type { SessionId } from "@chili/protocol";
import { HttpRuntimeClient } from "./client.js";

test("HTTP client validates bounded outline previews, timestamps and turn counts", async () => {
  const turn = { id: "work", messageId: "msg", createdAt: 10, prompt: "Question", reply: "Answer" };
  const valid = { sessionId: "child", turns: [turn] };
  let payload: unknown = valid;
  const signal = new AbortController().signal;
  const client = new HttpRuntimeClient({ baseUrl: "http://test", fetch: (async (url, init) => {
    expect(String(url)).toBe("http://test/sessions/root/outline?targetSessionId=child");
    expect(init?.signal).toBe(signal);
    return Response.json(payload);
  }) as typeof fetch });
  const read = () => client.conversationOutline({ sessionId: "root" as SessionId, targetSessionId: "child", signal });
  expect(await read()).toEqual(valid);
  for (const invalid of [{ prompt: "x".repeat(161) }, { reply: "x".repeat(241) }, { messageId: "" }, { createdAt: -1 }]) {
    payload = { sessionId: "child", turns: [{ ...turn, ...invalid }] };
    await expect(read()).rejects.toThrow();
  }
  for (const invalid of [{ sessionId: "child", turns: Array(2001).fill(turn) }, { sessionId: "child", turns: [], truncated: "true" }]) {
    payload = invalid;
    await expect(read()).rejects.toThrow();
  }
});
