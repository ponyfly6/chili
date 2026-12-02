import { expect, test } from "bun:test";
import type { RuntimeEvent, SessionId } from "@chili/protocol";
import { SqliteEventStore } from "./sqlite-event-store.js";
import { ObservableEventStore } from "./observable-event-store.js";
import { INTERRUPTED_TOOL_ERROR } from "./session-inputs.js";

const sid = "history" as SessionId;
const event = (id: string, type: string, payload: unknown, sessionId = sid): RuntimeEvent => ({ id, type, payload, time: 1, sessionId }) as RuntimeEvent;
async function fixture(run: (store: SqliteEventStore) => Promise<void>) {
  const store = new SqliteEventStore(":memory:");
  try { await store.append(event("created", "session.created", { sessionId: sid, cwd: "/repo" })); await run(store); }
  finally { store.close(); }
}
async function message(store: SqliteEventStore, id: string, text: string, synthetic = false) {
  await store.append(event(`m_${id}`, "message.created", { messageId: id, role: "assistant" }));
  await store.append(event(`p_${id}`, "message.part_added", { messageId: id, part: { id: `part_${id}`, messageId: id, sessionId: sid, type: "text", text, ...(synthetic ? { synthetic } : {}) } }));
}

test("legacy reasoning rows with delta events omit unknown durations", async () => fixture(async (store) => {
  const messageId = "legacy";
  const part = { id: "reason", messageId, sessionId: sid, type: "reasoning", text: "old" };
  await store.append(event("message", "message.created", { messageId, role: "assistant" }));
  await store.append(event("part", "message.part_added", { messageId, part }));
  await store.append(event("delta", "message.part_delta", { messageId, partId: part.id, field: "text", delta: " thought" }));
  expect((await store.historyMessage({ sessionId: sid, messageId })).parts).toEqual([
    { id: "reason", type: "reasoning", text: "old thought", hasMore: false },
  ]);
}));

test("history replaces obsolete outage wording only on synthetic checkpoints", async () => fixture(async (store) => {
  const text = "Incomplete partial result saved before the model request failed. This is not a complete answer.\n\n- tool_search: completed\n\nThe task remains incomplete. Continue after the model service recovers.";
  await message(store, "legacy_checkpoint", text, true);
  await message(store, "ordinary_message", text);
  const page = await store.conversationPage({ sessionId: sid });
  expect(page.messages.map((entry) => entry.parts[0]?.text)).toEqual([
    "The task remains incomplete. Partial progress was saved.\n\n- tool_search: completed",
    text,
  ]);
}));

test("message pagination crosses oversized content and equal timestamps without losing a message", async () => fixture(async (store) => {
  for (let i = 0; i < 53; i++) await message(store, `message_${53 - i}`, i === 26 ? "大🙂".repeat(700_000) : `text ${i}`);
  const ids: string[] = [];
  let beforeMessageId: string | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await store.conversationPage({ sessionId: sid, limit: 10, ...(beforeMessageId ? { beforeMessageId } : {}) });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(100_000);
    ids.unshift(...result.messages.map((message) => message.id));
    beforeMessageId = result.nextBeforeMessageId;
    if (!beforeMessageId) break;
  }
  expect(ids).toEqual(Array.from({ length: 53 }, (_, i) => `message_${53 - i}`));
  expect((await store.historyMessage({ sessionId: sid, messageId: "message_27" })).parts[0]?.hasMore).toBe(true);
}));

test("default conversation page covers tool-heavy user tasks without prematurely paginating", async () => fixture(async (store) => {
  for (let turn = 1; turn <= 2; turn += 1) {
    await store.append(event(`u_${turn}`, "message.created", { messageId: `user_${turn}`, role: "user" }));
    await store.append(event(`up_${turn}`, "message.part_added", { messageId: `user_${turn}`, part: { id: `part_u_${turn}`, messageId: `user_${turn}`, sessionId: sid, type: "text", text: `Task ${turn}` } }));
    for (let step = 1; step <= 14; step += 1) {
      await store.append(event(`a_${turn}_${step}`, "message.created", { messageId: `assist_${turn}_${step}`, role: "assistant" }));
      await store.append(event(`ap_${turn}_${step}`, "message.part_added", { messageId: `assist_${turn}_${step}`, part: { id: `part_a_${turn}_${step}`, messageId: `assist_${turn}_${step}`, sessionId: sid, type: "tool_call", callId: `call_${turn}_${step}`, toolName: "read", input: {}, status: "completed" } }));
      await store.append(event(`t_${turn}_${step}`, "message.created", { messageId: `tool_${turn}_${step}`, role: "tool" }));
      await store.append(event(`tp_${turn}_${step}`, "message.part_added", { messageId: `tool_${turn}_${step}`, part: { id: `part_t_${turn}_${step}`, messageId: `tool_${turn}_${step}`, sessionId: sid, type: "tool_result", callId: `call_${turn}_${step}`, output: "ok" } }));
    }
    await message(store, `final_${turn}`, `Done ${turn}`);
  }
  const page = await store.conversationPage({ sessionId: sid });
  expect(page.messages).toHaveLength(60);
  expect(page.nextBeforeMessageId).toBeUndefined();
}));

test("default conversation page still paginates cleanly once it has enough user turns", async () => fixture(async (store) => {
  for (let turn = 1; turn <= 15; turn += 1) {
    await store.append(event(`u_${turn}`, "message.created", { messageId: `user_${turn}`, role: "user" }));
    await store.append(event(`up_${turn}`, "message.part_added", { messageId: `user_${turn}`, part: { id: `part_u_${turn}`, messageId: `user_${turn}`, sessionId: sid, type: "text", text: `Prompt ${turn}` } }));
    await message(store, `reply_${turn}`, `Answer ${turn}`);
  }
  const first = await store.conversationPage({ sessionId: sid });
  expect(first.messages).toHaveLength(20);
  expect(first.messages[0]?.id).toBe("user_6");
  expect(first.nextBeforeMessageId).toBe("user_6");
  const second = await store.conversationPage({ sessionId: sid, beforeMessageId: first.nextBeforeMessageId! });
  expect(second.messages).toHaveLength(10);
  expect(second.messages[0]?.id).toBe("user_1");
  expect(second.nextBeforeMessageId).toBeUndefined();
}));

test("long Chinese replies up to 64KB stay complete in previews without triggering full-content paging", async () => fixture(async (store) => {
  const mediumChinese = "这是一段完整的中文技术回复，用来确认常规长回答不会被过早截断。".repeat(300); // ~27KB UTF-8
  await message(store, "medium_zh", mediumChinese);
  const page = await store.conversationPage({ sessionId: sid });
  expect(page.messages[0]?.parts[0]?.text).toBe(mediumChinese);
  expect(page.messages[0]?.parts[0]?.hasMore).toBe(false);
}));

test("large Unicode content can be reconstructed through bounded byte cursors", async () => fixture(async (store) => {
  const text = "a🙂中文\n".repeat(80_000);
  await message(store, "large", text);
  let offset = 0;
  let rebuilt = "";
  do {
    const chunk = await store.historyContent({ sessionId: sid, kind: "part", id: "part_large", field: "text", offset });
    expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(32768);
    expect(chunk.text).not.toContain("�");
    rebuilt += chunk.text;
    if (chunk.nextOffset === undefined) break;
    expect(chunk.nextOffset).toBeGreaterThan(offset);
    offset = chunk.nextOffset;
  } while (true);
  expect(rebuilt).toBe(text);
}));

test("message parts page independently so a single huge message never consumes all history", async () => fixture(async (store) => {
  await message(store, "many", "first");
  for (let i = 1; i < 70; i++) await store.append(event(`part_event_${i}`, "message.part_added", { messageId: "many", part: { id: `part_${i}`, messageId: "many", sessionId: sid, type: "text", text: `body ${i}` } }));
  const seen: string[] = [];
  let partOffset = 0;
  do {
    const page = await store.historyMessage({ sessionId: sid, messageId: "many", partOffset });
    seen.push(...page.parts.map((part) => part.id));
    if (page.nextPartOffset === undefined) break;
    partOffset = page.nextPartOffset;
  } while (true);
  expect(new Set(seen).size).toBe(70);
}));

test("legacy uncheckpointed deltas remain readable without replaying or merging the whole transcript", async () => fixture(async (store) => {
  await message(store, "legacy", "base🙂");
  const chunks = ["一".repeat(40_000), "🙂last"];
  for (const [i, delta] of chunks.entries()) await store.append(event(`delta_${i}`, "message.part_delta", { messageId: "legacy", partId: "part_legacy", field: "text", delta }));
  const preview = (await store.conversationPage({ sessionId: sid })).messages[0]!.parts[0]!;
  expect(preview.hasMore).toBe(true);
  expect(preview.text.startsWith("base🙂一")).toBe(true);
  let offset = 0;
  let rebuilt = "";
  for (;;) {
    const chunk = await store.historyContent({ sessionId: sid, kind: "part", id: preview.id, field: "text", offset });
    rebuilt += chunk.text;
    if (chunk.nextOffset === undefined) break;
    expect(chunk.nextOffset).toBeGreaterThan(offset);
    offset = chunk.nextOffset;
  }
  expect(rebuilt).toBe(`base🙂${chunks.join("")}`);
}));

test("tools carry no arguments or results in message previews and children load separately", async () => fixture(async (store) => {
  await store.append(event("m", "message.created", { messageId: "tool_message", role: "assistant" }));
  await store.append(event("call_part", "message.part_added", { messageId: "tool_message", part: { id: "tool_part", messageId: "tool_message", sessionId: sid, type: "tool_call", callId: "parent", toolName: "code_mode", input: { private: "ARGUMENT_SECRET" }, status: "completed" } }));
  expect(await store.historyTools({ sessionId: sid, parentCallId: "parent" })).toEqual({
    sessionId: sid, parentCallId: "parent", tools: [],
  });
  await expect(store.historyTools({ sessionId: "foreign", parentCallId: "parent" })).rejects.toThrow("Unknown parent tool");
  await store.append(event("call_start", "tool.call_started", { callId: "parent", turnId: "turn", toolName: "code_mode", input: { private: "ARGUMENT_SECRET" } }));
  await store.append(event("call_finish", "tool.call_finished", { callId: "parent", status: "completed", output: "RESULT_SECRET".repeat(50_000) }));
  for (let i = 0; i < 55; i++) await store.append(event(`child_${i}`, "tool.call_started", { callId: `nested_${i}`, parentCallId: "parent", turnId: "turn", toolName: "bash", input: { command: "hidden" } }));
  const page = await store.conversationPage({ sessionId: sid });
  expect(JSON.stringify(page)).not.toContain("SECRET");
  expect(JSON.stringify(page)).not.toContain("nested_");
  expect((await store.historyContent({ sessionId: sid, kind: "tool", id: "parent", field: "input" })).text).toContain("ARGUMENT_SECRET");
  expect((await store.historyContent({ sessionId: sid, kind: "tool", id: "parent", field: "output" })).nextOffset).toBeDefined();
  const first = await store.historyTools({ sessionId: sid, parentCallId: "parent" });
  expect(first.tools).toHaveLength(50);
  expect((await store.historyTools({ sessionId: sid, parentCallId: "parent", afterToolId: first.nextAfterToolId! })).tools).toHaveLength(5);
}));

test("history queries reject foreign cursors, messages, parts and tools", async () => fixture(async (store) => {
  await message(store, "known", "hello");
  await expect(store.conversationPage({ sessionId: "foreign", beforeMessageId: "known" })).rejects.toThrow();
  await expect(store.historyMessage({ sessionId: "foreign", messageId: "known" })).rejects.toThrow();
  await expect(store.historyContent({ sessionId: "foreign", kind: "part", id: "part_known", field: "text" })).rejects.toThrow();
  await expect(store.historyTools({ sessionId: sid, parentCallId: "missing" })).rejects.toThrow("Unknown parent tool");
}));

test("oversized tool arguments serialize in bounded chunks without hydrating opaque references", async () => fixture(async (store) => {
  const input = { code: '中文🙂\\\"\n'.repeat(100_000), nested: [true, { literal: { $chiliContent: { key: "untrusted" } } }] };
  await store.append(event("large_input", "tool.call_started", { callId: "large_tool", turnId: "turn", toolName: "code_mode", input }));
  let offset = 0;
  let rebuilt = "";
  for (;;) {
    const chunk = await store.historyContent({ sessionId: sid, kind: "tool", id: "large_tool", field: "input", offset });
    expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(32768);
    rebuilt += chunk.text;
    if (chunk.nextOffset === undefined) break;
    expect(chunk.nextOffset).toBeGreaterThan(offset);
    offset = chunk.nextOffset;
  }
  expect(JSON.parse(rebuilt)).toEqual(input);
}));

test("state-only snapshot does not hydrate even an oversized latest message", async () => fixture(async (store) => {
  await message(store, "huge", "x".repeat(4_100_000));
  const snapshot = await store.runtimeSnapshot({ sessionId: sid, controlsOnly: true });
  expect(snapshot.events.some((event) => event.type.startsWith("message."))).toBe(false);
  expect(snapshot.truncated).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(10_000);
}));

test("in-progress streamed text appears in message previews before the durable commit", async () => fixture(async (store) => {
  const live = new ObservableEventStore(store);
  await live.append(event("live_message", "message.created", { messageId: "live", role: "assistant" }));
  await live.append(event("live_delta", "message.part_stream_delta", { messageId: "live", partId: "stream", partType: "text", delta: "streamed text", offset: 0 }));
  expect((await live.conversationPage!({ sessionId: sid })).messages[0]?.parts[0]?.text).toBe("streamed text");
  expect((await live.historyContent!({ sessionId: sid, kind: "part", id: "stream", field: "text" })).text).toBe("streamed text");
}));


test("compaction stays within its original task and all summary content is process metadata", async () => fixture(async (store) => {
  await store.append(event("u", "message.created", { messageId: "original", role: "user" }));
  await store.append(event("up", "message.part_added", { messageId: "original", part: { id: "original_part", messageId: "original", sessionId: sid, type: "text", text: "Work" } }));
  await store.append(event("c", "message.created", { messageId: "compact", role: "user" }));
  for (const part of [{ id: "compact_text", type: "text", text: "Synthetic context", synthetic: true }, { id: "compact_meta", type: "compaction", summary: "Summary", boundaryMessageId: "original", reason: "budget" }])
    await store.append(event(part.id, "message.part_added", { messageId: "compact", part: { ...part, messageId: "compact", sessionId: sid } }));
  await message(store, "response", "Finished");
  const page = await store.conversationPage({ sessionId: sid, limit: 2 });
  expect(page.messages.map((m) => m.workId)).toEqual(["original", "original"]);
  // A page that starts mid-task still knows when its task began.
  const original = (await store.conversationPage({ sessionId: sid })).messages.find((m) => m.id === "original")!;
  expect(page.messages.map((m) => m.workStartedAt)).toEqual([original.createdAt, original.createdAt]);
  expect(page.messages[0]?.parts.every((part) => part.process)).toBe(true);
  expect(page.messages[1]?.parts[0]?.process).toBeUndefined();
}));

test("a tool cut off by a restart reads as interrupted, without the note meant for the model", async () => fixture(async (store) => {
  await store.append(event("work", "message.created", { messageId: "work", role: "assistant" }));
  for (const [callId, error] of [["cut", INTERRUPTED_TOOL_ERROR], ["broken", "Code mode script: TypeError"]] as const) {
    await store.append(event(`${callId}_part`, "message.part_added", { messageId: "work",
      part: { id: `${callId}_part`, messageId: "work", sessionId: sid, type: "tool_call", callId, toolName: "code_mode", input: {}, status: "running" } }));
    await store.append(event(`${callId}_start`, "tool.call_started", { callId, turnId: "turn", toolName: "code_mode", input: {} }));
    await store.append(event(`${callId}_done`, "tool.call_finished", { callId, status: "failed", synthetic: true, error }));
  }
  const parts = (await store.conversationPage({ sessionId: sid })).messages[0]!.parts;
  expect(parts.map(({ status, errorSummary }) => ({ status, errorSummary }))).toEqual([
    { status: "interrupted", errorSummary: undefined },
    { status: "failed", errorSummary: "Code mode script: TypeError" },
  ]);
}));

test("history and recovery use the review reason, preserving the full model-facing error", async () => fixture(async (store) => {
  const reason = "Outside the requested task.";
  const modelError = `Tool denied: bash. Do not pursue the same outcome through another tool, command, or script.\n${reason}`;
  await store.append(event("message", "message.created", { messageId: "work", role: "assistant" }));
  await store.append(event("parent", "tool.call_started", { callId: "parent", turnId: "turn", toolName: "code_mode", input: {} }));
  await store.append(event("start", "tool.call_started", { callId: "child", parentCallId: "parent", turnId: "turn", toolName: "bash", input: {} }));
  await store.append(event("finish", "tool.call_finished", { callId: "child", status: "failed", error: modelError, reviewDenialReason: reason }));
  for (const part of [
    { type: "tool_call", toolName: "bash", input: {}, status: "failed" },
    { type: "tool_result", output: "", error: modelError },
  ]) {
    await store.append(event(part.type, "message.part_added", { messageId: "work", part: {
      ...part, id: part.type, messageId: "work", sessionId: sid, callId: "child",
    } }));
  }
  const expected = { status: "rejected", errorSummary: reason };
  const page = await store.conversationPage({ sessionId: sid });
  expect(page.messages[0]?.parts).toMatchObject([expected, expected]);
  expect((await store.historyTools({ sessionId: sid, parentCallId: "parent" })).tools).toMatchObject([expected]);
  expect((await store.historyContent({ sessionId: sid, kind: "tool", id: "child", field: "error" })).text).toBe(modelError);
  for (const controlsOnly of [false, true]) {
    const snapshot = await store.runtimeSnapshot({ sessionId: sid, controlsOnly });
    expect(snapshot.events).toContainEqual(expect.objectContaining({
      type: "tool.call_finished", payload: expect.objectContaining({ callId: "child", status: "failed", reviewDenialReason: reason }),
    }));
  }
}));

test("history preserves legacy failures and catalog changes without inferring a review verdict from text", async () => fixture(async (store) => {
  await store.append(event("message", "message.created", { messageId: "work", role: "assistant" }));
  for (const [callId, error] of [
    ["legacy", "Tool denied: bash. Do not pursue the same outcome through another tool, command, or script."],
    ["changed", "Tool denied: bash. Tool catalog changed after preparation; prepare a new call."],
  ] as const) {
    await store.append(event(`${callId}_start`, "tool.call_started", { callId, turnId: "turn", toolName: "bash", input: {} }));
    if (callId === "legacy") await store.append(event("old_review", "tool.call_updated", {
      callId, status: "validating", metadata: { review: { decision: "deny", reason: "Legacy reviewer reason" } },
    }));
    await store.append(event(`${callId}_finish`, "tool.call_finished", { callId, status: "failed", error }));
    await store.append(event(`${callId}_part`, "message.part_added", { messageId: "work", part: {
      id: callId, messageId: "work", sessionId: sid, type: "tool_result", callId, output: "", error,
    } }));
    const part = (await store.historyMessage({ sessionId: sid, messageId: "work" })).parts.at(-1);
    expect(part).toMatchObject({ callId, status: "failed", errorSummary: error });
    expect(part?.denialKind).toBeUndefined();
  }
}));

test("history projects structured readOnly and sandbox/review denialKind without guessing from error text", async () => fixture(async (store) => {
  await store.append(event("msg", "message.created", { messageId: "work", role: "assistant" }));
  await store.append(event("cm_start", "tool.call_started", { callId: "cm", turnId: "turn", toolName: "code_mode", input: {} }));
  const cases = [
    { callId: "ro_skill", parentCallId: "cm", toolName: "activate_skill", status: "completed" as const, readOnly: true },
    { callId: "rw_edit", parentCallId: "cm", toolName: "edit", status: "completed" as const, readOnly: false },
    { callId: "sb_fail", toolName: "bash", status: "failed" as const, readOnly: false, error: "macOS Seatbelt unavailable", errorDetails: { name: "SandboxLaunchRefusedError", message: "macOS Seatbelt unavailable" } },
    { callId: "ssh_fail", toolName: "bash", status: "failed" as const, readOnly: false, error: "git@host: Permission denied (publickey). push rejected" },
  ];
  for (const item of cases) {
    await store.append(event(`${item.callId}_s`, "tool.call_started", {
      callId: item.callId, turnId: "turn", toolName: item.toolName, input: {},
      ...(item.parentCallId ? { parentCallId: item.parentCallId } : {}),
    }));
    await store.append(event(`${item.callId}_f`, "tool.call_finished", {
      callId: item.callId, status: item.status, readOnly: item.readOnly,
      ...(item.error ? { error: item.error } : {}),
      ...(item.errorDetails ? { errorDetails: item.errorDetails } : {}),
    }));
    if (!item.parentCallId) {
      await store.append(event(`${item.callId}_p`, "message.part_added", {
        messageId: "work", part: { id: item.callId, messageId: "work", sessionId: sid, type: "tool_call", callId: item.callId, toolName: item.toolName, input: {}, status: item.status },
      }));
    }
  }
  const children = (await store.historyTools({ sessionId: sid, parentCallId: "cm" })).tools;
  expect(children).toMatchObject([
    { id: "ro_skill", readOnly: true },
    { id: "rw_edit", readOnly: false },
  ]);
  const parts = (await store.conversationPage({ sessionId: sid })).messages[0]!.parts;
  expect(parts.find((part) => part.callId === "sb_fail")).toMatchObject({ status: "failed", readOnly: false, denialKind: "sandbox" });
  const sshPart = parts.find((part) => part.callId === "ssh_fail");
  expect(sshPart).toMatchObject({ status: "failed", readOnly: false });
  expect(sshPart?.denialKind).toBeUndefined();
}));

test("receipt-less history ends at the terminal task status across steps and pages", async () => fixture(async (store) => {
  await store.append(event("user", "message.created", { role: "user", messageId: "u", turnId: "t1" }));
  await store.append(event("done1", "turn.completed", { turnId: "t1", status: "completed" }));
  await store.append(event("answer", "message.created", { role: "assistant", messageId: "a", turnId: "t2" }));
  expect((await store.historyMessage({ sessionId: sid, messageId: "a" })).workEndedAt).toBeUndefined();
  await store.append({ ...event("idle", "session.status_changed", { sessionId: sid, turnId: "t2", status: "idle" }), time: 77 as RuntimeEvent["time"] });
  await store.append(event("next_user", "message.created", { role: "user", messageId: "u2", turnId: "t3" }));
  expect((await store.conversationPage({ sessionId: sid, limit: 1, beforeMessageId: "u2" })).messages[0]).toMatchObject({ workId: "u", workEndedAt: 77 });
  expect((await store.historyMessage({ sessionId: sid, messageId: "u2" })).workEndedAt).toBeUndefined();
}));

test("stats collapse cumulative metadata, ignore incomplete requests and count finished parent tools once", async () => fixture(async (store) => {
  const append = (id: string, type: string, payload: unknown, time = 1) =>
    store.append({ ...event(id, type, payload), time: time as RuntimeEvent["time"] });
  await append("u1", "message.created", { role: "user", messageId: "u1", turnId: "a" });
  await append("a1", "turn.model_metadata", { turnId: "a", contextWindowTokens: 1000, usage: { inputTokens: 10, outputTokens: 1 } });
  await append("a2", "turn.model_metadata", { turnId: "a", usage: { inputTokens: 10, outputTokens: 2 } });
  await append("a3", "turn.completed", { turnId: "a", status: "completed" });
  await append("summary", "message.created", { role: "user", messageId: "summary", turnId: "compact" });
  await append("boundary", "message.part_added", { messageId: "summary", part: { sessionId: sid, messageId: "summary", id: "p", type: "compaction" } });
  await append("compacted", "turn.completed", { turnId: "compact", status: "completed" });
  await append("timed", "turn.model_metadata", { turnId: "b", contextWindowTokens: 500, usage: { inputTokens: 3, outputTokens: 1 },
    timing: { requestStartedAt: 10, firstTokenAt: 20, streamEndedAt: 70 }, contextBreakdown: { system: 1, tools: 1, messages: 4 } });
  await append("b3", "turn.completed", { turnId: "b", status: "cancelled" }); // Tool interruption after the model finished.
  await append("u2", "message.created", { role: "user", messageId: "u2", turnId: "c" });
  await append("incomplete", "turn.model_metadata", { turnId: "c", usage: { outputTokens: 900 } });
  await append("tool", "tool.call_started", { turnId: "b", callId: "parent", toolName: "code_mode", input: {} }, 100);
  await append("child", "tool.call_started", { turnId: "b", callId: "child", parentCallId: "parent", toolName: "read", input: {} }, 110);
  await append("childDone", "tool.call_finished", { callId: "child", status: "completed" }, 140);
  expect((await store.sessionStats({ sessionId: sid })).toolTimeMs).toBeUndefined();
  await append("toolDone", "tool.call_finished", { callId: "parent", status: "completed" }, 150);
  expect(await store.sessionStats({ sessionId: sid })).toEqual({
    turns: 1, steps: 2, cacheHitRate: 0, tokens: { input: 13, cacheRead: 0, cacheWrite: 0, output: 3, total: 16 },
    context: { usedTokens: 3, windowTokens: 500, breakdown: { system: 1, tools: 1, messages: 4 } },
    averageFirstTokenMs: 10, modelTimeMs: 60, toolTimeMs: 50, outputTokensPerSecond: 20,
  });
}));

test("outline matches consecutive history work IDs and reads first user and last assistant text", async () => fixture(async (store) => {
  await message(store, "prelude", "Welcome");
  await store.append(event("user", "message.created", { messageId: "u", role: "user" }));
  const part = async (id: string, messageId: string, text: string, displayText?: string) => {
    await store.append(event(id, "message.part_added", { messageId, part: { id, sessionId: sid, messageId, type: "text", text, displayText } }));
  };
  await part("prompt", "u", "raw prompt", "# **A**  [link](https://example.test)");
  await part("later_prompt", "u", "second part");
  await message(store, "draft", "Earlier reasoning");
  await message(store, "answer", "Earlier text part");
  await part("final_part", "answer", "🙂".repeat(50_000));
  await store.append(event("empty_assistant", "message.created", { messageId: "empty", role: "assistant" }));
  await store.append(event("next_user", "message.created", { messageId: "next", role: "user" }));
  const page = await store.conversationPage({ sessionId: sid });
  const starts = page.messages.filter((m, i, all) => m.workId !== all[i - 1]?.workId);
  const outline = await store.conversationOutline({ sessionId: sid });
  expect(outline.turns.map((t) => [t.id, t.messageId, t.createdAt])).toEqual(starts.map((m) => [m.workId ?? m.id, m.id, m.createdAt]));
  expect(outline.turns).toEqual([
    { id: "prelude", messageId: "prelude", createdAt: 1, prompt: "", reply: "Welcome" },
    { id: "u", messageId: "u", createdAt: 1, prompt: "A link", reply: "🙂".repeat(119) + "…" },
    { id: "next", messageId: "next", createdAt: 1, prompt: "" },
  ]);
  const jump = await store.conversationPage({ sessionId: sid, throughMessageId: "answer", beforeMessageId: "next", limit: 1 });
  expect(jump.messages.map((m) => m.id)).toEqual(["u", "draft", "answer", "empty"]);
  expect(jump.nextBeforeMessageId).toBe("u");
  expect((await store.conversationPage({ sessionId: sid, beforeMessageId: jump.nextBeforeMessageId! })).messages.map((m) => m.id)).toEqual(["prelude"]);
  expect((await store.conversationPage({ sessionId: sid, throughMessageId: "prelude" })).nextBeforeMessageId).toBeUndefined();
  await expect(store.conversationPage({ sessionId: sid, throughMessageId: "missing" })).rejects.toThrow("Unknown message cursor");
}));

test("outline keeps the newest 2000 tasks and a capped jump continues at its oldest returned message", async () => fixture(async (store) => {
  const ids = Array.from({ length: 2001 }, (_, i) => `u_${i}`);
  await store.appendMany(ids.map((id) => event(id, "message.created", { messageId: id, role: "user" })));
  const outline = await store.conversationOutline({ sessionId: sid });
  expect(outline.truncated).toBe(true);
  expect(outline.turns.map((t) => t.id)).toEqual(ids.slice(1));
  const jump = await store.conversationPage({ sessionId: sid, throughMessageId: ids[0]! });
  expect(jump.messages.map((m) => m.id)).toEqual(ids.slice(-600));
  expect(jump.nextBeforeMessageId).toBe(ids.at(-600)!);
  const older = await store.conversationPage({ sessionId: sid, throughMessageId: ids[0]!, beforeMessageId: jump.nextBeforeMessageId! });
  expect(older.messages.map((m) => m.id)).toEqual(ids.slice(-1200, -600));
}));
