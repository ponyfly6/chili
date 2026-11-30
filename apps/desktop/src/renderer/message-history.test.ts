import { expect, test } from "bun:test";
import type { ConversationPage, HistoryMessage } from "@chili/protocol";
import { forgetHistories, historyKey, MessageHistory, pendingHistory, prefetchHistory, rememberedHistory, rememberHistory } from "./message-history.js";
const message = (id: string): HistoryMessage => ({ id, sessionId: "s", role: "user", createdAt: 1, parts: [] });
const page = (ids: string[], nextBeforeMessageId?: string): ConversationPage => ({ sessionId: "s", messages: ids.map(message), ...(nextBeforeMessageId ? { nextBeforeMessageId } : {}) });

test("older pages prepend without duplicate boundary messages or timestamp sorting", async () => {
  const history = new MessageHistory(async (before) => before ? page(["z", "b"]) : page(["a", "c"], "a"), () => {});
  await history.refresh(); await history.older();
  expect(history.state.messages.map((message) => message.id)).toEqual(["z", "b", "a", "c"]);
  expect(history.state.before).toBeUndefined();
});
test("refresh bridges multiple new pages after a reconnect without dropping an intermediate message", async () => {
  let initial = true;
  const history = new MessageHistory(async (before) => initial ? page(["a", "b"], "a") : before === "e" ? page(["c", "d"], "c") : before === "c" ? page(["a", "b"], "a") : page(["e", "f"], "e"), () => {});
  await history.refresh(); initial = false; await history.refresh();
  expect(history.state.messages.map((message) => message.id)).toEqual(["a", "b", "c", "d", "e", "f"]);
  expect(history.state.before).toBe("a");
});
test("failed older read preserves content and cursor for retry", async () => {
  let fail = true;
  const history = new MessageHistory(async (before) => { if (!before) return page(["new"], "new"); if (fail) throw new Error("offline"); return page(["old"]); }, () => {});
  await history.refresh(); await history.older();
  expect(history.state.messages[0]?.id).toBe("new"); expect(history.state.before).toBe("new");
  fail = false; await history.older(); expect(history.state.messages[0]?.id).toBe("old");
});
test("unmounted project cannot publish a delayed page", async () => {
  let resolve!: (value: ConversationPage) => void;
  let publications = 0;
  const history = new MessageHistory(() => new Promise((done) => { resolve = done; }), () => { publications++; });
  const pending = history.refresh(); history.dispose(); resolve(page(["old_project"])); await pending;
  expect(publications).toBe(1); expect(history.state.messages).toEqual([]);
});

test("a reopened task starts from its remembered history and refreshes it in place", async () => {
  forgetHistories();
  const key = historyKey("p", "s");
  rememberHistory(key, { messages: [message("old"), message("a"), message("b")], before: "old" });
  const remembered = rememberedHistory(key)!;
  const history = new MessageHistory(async () => page(["a", "b", "c"], "a"), () => {}, remembered);
  expect(history.state.messages.map((item) => item.id)).toEqual(["old", "a", "b"]);
  await history.refresh();
  expect(history.state.messages.map((item) => item.id)).toEqual(["old", "a", "b", "c"]);
  expect(history.state.before).toBe("old");
});

test("hover prefetch reads once while fresh, then merges a newer page with what is remembered", async () => {
  forgetHistories();
  let now = 1_000;
  let reads = 0;
  const key = historyKey("p", "s");
  await prefetchHistory(key, async () => { reads += 1; return page(["a", "b"], "a"); }, 3_000, () => now);
  await prefetchHistory(key, async () => { reads += 1; return page(["a", "b"], "a"); }, 3_000, () => now);
  expect(reads).toBe(1);
  expect(rememberedHistory(key)?.messages.map((item) => item.id)).toEqual(["a", "b"]);
  now += 5_000;
  await prefetchHistory(key, async () => { reads += 1; return page(["b", "c"], "b"); }, 3_000, () => now);
  expect(reads).toBe(2);
  expect(rememberedHistory(key)).toMatchObject({ before: "a", at: now });
  expect(rememberedHistory(key)?.messages.map((item) => item.id)).toEqual(["a", "b", "c"]);
  forgetHistories();
});

test("an empty first page stays visible on reopen and throughout its background refresh", async () => {
  forgetHistories();
  const key = historyKey("p", "s");
  let reads = 0;
  const readEmpty = async () => { reads += 1; return page([]); };
  await prefetchHistory(key, readEmpty);
  await prefetchHistory(key, readEmpty);
  expect(reads).toBe(1);
  expect(rememberedHistory(historyKey("other", "s"))).toBeUndefined();
  const history = new MessageHistory(async () => page(["new"]), () => {}, rememberedHistory(key));
  expect(history.state).toMatchObject({ hasPage: true, loading: false, messages: [] });
  const refresh = history.refresh();
  expect(history.state).toMatchObject({ hasPage: true, loading: true, messages: [] });
  await refresh;
  expect(history.state.messages.map((item) => item.id)).toEqual(["new"]);
});

test("a failed prefetch leaves the first page unknown and permits another read", async () => {
  forgetHistories();
  const key = historyKey("p", "s");
  await prefetchHistory(key, async () => { throw new Error("offline"); });
  expect(rememberedHistory(key)).toBeUndefined();
  expect(pendingHistory(key)).toBeUndefined();
  await prefetchHistory(key, async () => page([]));
  expect(rememberedHistory(key)?.messages).toEqual([]);
});

test("a delayed hover read cannot replace a newer page saved by the open conversation", async () => {
  forgetHistories();
  const key = historyKey("p", "s");
  let resolve!: (value: ConversationPage) => void;
  const prefetch = prefetchHistory(key, () => new Promise((done) => { resolve = done; }));
  rememberHistory(key, { messages: [message("latest")] });
  resolve(page([]));
  await prefetch;
  expect(rememberedHistory(key)?.messages.map((item) => item.id)).toEqual(["latest"]);
});

test("opening a task while its prefetch is in flight joins that read and adopts its page", async () => {
  forgetHistories();
  const key = historyKey("p", "s");
  let resolve!: (value: ConversationPage) => void;
  let reads = 0;
  const first = prefetchHistory(key, () => { reads += 1; return new Promise((done) => { resolve = done; }); });
  const second = prefetchHistory(key, async () => { reads += 1; return page(["x"]); });
  expect(second).toBe(first);
  expect(pendingHistory(key)).toBe(first);
  const shown: string[][] = [];
  const history = new MessageHistory(async () => page(["a", "b"], "a"), (state) => { shown.push(state.messages.map((item) => item.id)); });
  resolve(page(["a", "b"], "a"));
  await pendingHistory(key);
  history.adopt(rememberedHistory(key)!);
  expect(reads).toBe(1);
  expect(shown[0]).toEqual(["a", "b"]);
  expect(pendingHistory(key)).toBeUndefined();
  history.adopt({ messages: [message("other")], at: 0 });
  expect(history.state.messages.map((item) => item.id)).toEqual(["a", "b"]);
  forgetHistories();
});
