import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseChiliEvent, type ApprovalId, type MessageId, type PartId, type RuntimeEvent,
  type SessionId, type TimestampMs, type ToolCallId, type TurnId } from "@chili/protocol";
import { HostOwnerClaim } from "./host-owner.js";
import { SqliteEventStore } from "./sqlite-event-store.js";

const source = "source" as SessionId;
const fork = "fork" as SessionId;
const time = 12 as TimestampMs;
const envelope = () => ({ id: crypto.randomUUID(), sessionId: source, time });

test("fork copies nested tools and external content into independently readable history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-fork-"));
  const path = join(dir, "events.sqlite");
  const owner = new HostOwnerClaim(path);
  let store = new SqliteEventStore(path, { hostOwnerToken: owner.token });
  const db = new Database(path);
  try {
    const turnId = "turn" as TurnId;
    const messageId = "assistant" as MessageId;
    const callId = "legacy_provider_id" as ToolCallId;
    const nested = "nested" as ToolCallId;
    const nestedOutput = "detailed result ".repeat(1000);
    const child = "child" as SessionId;
    const approvalId = "approval" as ApprovalId;
    const events: RuntimeEvent[] = [
      { ...envelope(), type: "session.created", payload: { sessionId: source, cwd: "/repo" } },
      { ...envelope(), type: "session.created", sessionId: child, payload: { sessionId: child, cwd: "/repo",
        agent: { parentSessionId: source, name: "research", path: "/root/research", policy: {} } } },
      { ...envelope(), type: "message.created", payload: { messageId, turnId, role: "assistant" } },
      { ...envelope(), type: "message.part_added", payload: { messageId, part: { sessionId: source, messageId,
        id: "callpart" as PartId, type: "tool_call", callId, toolName: "code_mode", input: {}, status: "completed" } } },
      { ...envelope(), type: "tool.call_started", payload: { turnId, callId, toolName: "code_mode", input: {} } },
      { ...envelope(), type: "tool.call_started", payload: { turnId, callId: nested, parentCallId: callId, toolName: "read", input: { path: "README.md" } } },
      { ...envelope(), type: "tool.call_finished", payload: { callId: nested, status: "completed", output: nestedOutput } },
      { ...envelope(), type: "tool.call_finished", payload: { callId, status: "completed", output: "Done" } },
      { ...envelope(), type: "message.part_added", payload: { messageId, part: { sessionId: source, messageId,
        id: "resultpart" as PartId, type: "tool_result", callId, output: "Done", structuredData: { callId: "opaque", data: nestedOutput } } } },
      { ...envelope(), type: "approval.requested", payload: { approvalId, callId, permission: "read", patterns: [] } },
      { ...envelope(), type: "approval.resolved", payload: { approvalId, decision: "allow_once" } },
    ];
    await store.append(events[0]!);
    await store.append({ ...envelope(), type: "message.created", payload: { messageId: "parent" as MessageId, role: "user" } });
    await store.appendMany(events.slice(1));
    db.query("update messages set parent_id = 'parent' where id = ?").run(messageId);
    store.mutateSessionInputs({ kind: "pause", sessionId: source });
    const original = await store.messages(source);
    const { session } = await store.forkSession({ sessionId: source, newSessionId: fork });
    expect(session).toMatchObject({ id: fork, cwd: "/repo", title: "repo · 分支", status: "active" });
    expect(db.query("select * from session_host_owners where root_session_id = ?").get(fork)).toBeNull();
    expect(db.query("select * from approvals where session_id = ?").get(fork)).toBeNull();
    expect(await store.childSessions(fork)).toEqual([]);
    expect(store.sessionInputQueue(fork)).toMatchObject({ paused: false, pendingCount: 0, items: [] });
    const [parent, msg] = await store.messages(fork);
    expect(msg!.parentId).toBe(parent!.id);
    expect(msg!.parentId).not.toBe("parent");
    expect(msg!.id).not.toBe(messageId);
    expect(msg!.turnId).not.toBe(turnId);
    expect(msg!.parts.map((part) => part.id)).not.toEqual(original[1]!.parts.map((part) => part.id));
    const call = msg!.parts[0]!;
    if (call.type !== "tool_call") throw new Error("Expected tool call");
    expect(call.callId).not.toBe(callId);
    expect(msg!.parts).toMatchObject([
      { type: "tool_call", providerCallId: callId, messageId: msg!.id, sessionId: fork },
      { type: "tool_result", callId: call.callId, providerCallId: callId, structuredData: { callId: "opaque", data: nestedOutput } },
    ]);
    const page = await store.conversationPage({ sessionId: fork });
    expect(page.messages[1]!.parts).toMatchObject([{ callId: call.callId, status: "completed" }, { callId: call.callId, status: "completed" }]);
    const tools = await store.historyTools({ sessionId: fork, parentCallId: call.callId });
    expect(tools.tools).toMatchObject([{ name: "read", status: "completed" }]);
    expect(tools.tools[0]!.id).not.toBe(nested);
    await store.append({ ...envelope(), type: "message.created", payload: { messageId: "later" as MessageId, role: "user" } });
    expect(await store.messages(fork)).toHaveLength(2);
    await store.deleteSession(source);
    store.close();
    store = new SqliteEventStore(path);
    expect(await store.historyMessage({ sessionId: fork, messageId: msg!.id })).toEqual(page.messages[1]!);
    expect(await store.historyContent({ sessionId: fork, kind: "tool", id: tools.tools[0]!.id, field: "output" })).toMatchObject({ text: nestedOutput });
    expect(await store.messages(fork)).toEqual([parent!, msg!]);
    const provenance = (await store.events({ sessionId: fork, type: "session.forked" }))[0]!;
    expect(parseChiliEvent(provenance)).toMatchObject({ sessionId: fork, payload: { sourceSessionId: source } });
    expect((await store.runtimeSnapshot({ sessionId: fork })).events.some((event) => event.type === "session.forked")).toBe(true);
  } finally {
    db.close();
    store.close();
    owner.release();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failure on the last fork event rolls back every projected row and permits a retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-fork-rollback-"));
  const path = join(dir, "events.sqlite");
  const store = new SqliteEventStore(path);
  const db = new Database(path);
  try {
    await store.append({ ...envelope(), type: "session.created", payload: { sessionId: source, cwd: "/repo" } });
    await store.append({ ...envelope(), type: "message.created", payload: { messageId: "first" as MessageId, role: "user" } });
    const messageId = "first" as MessageId;
    await store.append({ ...envelope(), type: "message.part_added", payload: { messageId,
      part: { id: "first-part" as PartId, messageId, sessionId: source, type: "text", text: "private content" } } });
    const contents = join(dir, "contents", "events.sqlite");
    const scopes = await readdir(contents);
    db.exec("create trigger fail_fork before insert on events when new.type = 'session.forked' begin select raise(abort, 'injected failure'); end");
    await expect(store.forkSession({ sessionId: source, newSessionId: fork })).rejects.toThrow("injected failure");
    expect(await store.session(fork)).toBeUndefined();
    expect(await store.events({ sessionId: fork })).toEqual([]);
    expect(await store.messages(fork)).toEqual([]);
    expect(await readdir(contents)).toEqual(scopes);
    db.exec("drop trigger fail_fork");
    db.query("update sessions set title = null where id = ?").run(source);
    expect((await store.forkSession({ sessionId: source, newSessionId: fork })).session).toMatchObject({ id: fork, title: "private content · 分支" });
    expect(await store.messages(fork)).toHaveLength(1);
  } finally {
    db.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("fork admission observes other connections and copies settled attribution without queue controls", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-fork-input-"));
  const path = join(dir, "events.sqlite");
  const writer = new SqliteEventStore(path);
  const reader = new SqliteEventStore(path);
  try {
    await writer.append({ ...envelope(), type: "session.created", payload: { sessionId: source, cwd: "/repo" } });
    const copy = () => reader.forkSession({ sessionId: source, newSessionId: fork });
    const claimId = "other-host-claim";
    expect(writer.claimSessionRun({ sessionId: source, claimId, time: Date.now(), leaseDurationMs: 60_000, sessionAccess: "root" }).status).toBe("claimed");
    await expect(copy()).rejects.toThrow("active runtime claim");
    writer.releaseSessionRun({ sessionId: source, claimId });
    const accept = (inputId: string, mode: "queue" | "followup", text: string, inputSource: string) => writer.mutateSessionInputs({
      kind: "accept", sessionId: source, inputId, submissionId: inputId, mode, source: inputSource, text,
      payload: JSON.stringify({ sessionId: source, text }),
    });
    accept("original-input", "queue", "human question", "local");
    await expect(copy()).rejects.toThrow();
    const parent = writer.mutateSessionInputs({ kind: "claim", sessionId: source, claimId, executionRef: "execution", leaseDurationMs: 60_000 }).input!;
    writer.mutateSessionInputs({ kind: "promote", sessionId: source, claimId, inputId: parent.inputId, text: "human question" });
    const attributed = "[Agent /root/research] findings";
    const agent = accept("followup-input", "followup", attributed, "agent:other-session").input!;
    writer.mutateSessionInputs({ kind: "join", sessionId: source, claimId, executionRef: "execution", inputId: agent.inputId,
      parentInputId: parent.inputId, expectedRevision: agent.revision, turnId: parent.turnId!, text: attributed });
    writer.mutateSessionInputs({ kind: "read", sessionId: source, claimId });
    writer.releaseSessionRun({ sessionId: source, claimId });
    await expect(copy()).rejects.toThrow(); // Claimed receipts still prevent a fork after their lease is lost.
    writer.mutateSessionInputs({ kind: "recover", sessionId: source });
    const before = (await reader.conversationPage({ sessionId: source })).messages;
    expect(reader.sessionInputQueue(source).paused).toBe(true);
    await copy();
    const after = (await reader.conversationPage({ sessionId: fork })).messages;
    expect(after).toHaveLength(2);
    expect(after[0]!.workId).toBe(after[0]!.inputId!);
    expect(after[1]!.workId).toBe(after[0]!.workId!);
    expect(after[1]!.senderAgentPath).toBe("/root/research");
    for (const [index, message] of after.entries()) {
      const original = before[index]!;
      expect(message.inputId).not.toBe(original.inputId);
      expect(message.submissionId).not.toBe(original.submissionId);
      expect(message.workStartedAt).toBe(original.workStartedAt);
      expect(message.workEndedAt).toBe(original.workEndedAt);
      expect(message.readAt).toBe(original.readAt);
      const input = reader.sessionInputForMessage(fork, message.id as MessageId)!;
      expect(input.claimId).toBeUndefined();
      expect(input.executionRef).toBeUndefined();
      expect(JSON.parse(input.payload).sessionId).toBe(fork);
    }
    expect(reader.sessionInputQueue(fork)).toMatchObject({ paused: false, items: [], interruptedCount: 0 });
  } finally {
    writer.close();
    reader.close();
    await rm(dir, { recursive: true, force: true });
  }
});
