import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalId, MessageId, SessionId, TimestampMs, ToolCallId, TurnId } from "@chili/protocol";
import { ObservableEventStore } from "./observable-event-store.js";
import { SqliteEventStore } from "./sqlite-event-store.js";

const sessionId = "session_inputs" as SessionId;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "chili-inputs-"));
  const path = join(root, "store.sqlite");
  const store = new SqliteEventStore(path);
  cleanup.push(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await store.append({ id: "created", type: "session.created", sessionId, time: Date.now() as TimestampMs, payload: { sessionId, cwd: root } });
  return { root, path, store };
}

function accept(store: SqliteEventStore | ObservableEventStore, submissionId = "submission_1", payload = '{"text":"first"}', mode: "queue" | "steer" = "queue") {
  return store.mutateSessionInputs({ kind: "accept", sessionId, submissionId, inputId: `input_${submissionId}`, mode, payload, text: "first", source: "local" });
}

function claim(store: SqliteEventStore, claimId = "claim_1", leaseDurationMs = 60_000) {
  return store.mutateSessionInputs({ kind: "claim", sessionId, claimId, executionRef: `execution_${claimId}`, leaseDurationMs });
}

test("accepted input survives a lost response and identical retries publish only once", async () => {
  const { path, store } = await fixture();
  const observed: string[] = [];
  const events = new ObservableEventStore(store);
  events.subscribe((event) => { observed.push(event.id); });
  const first = accept(events);
  expect(first.input?.state).toBe("pending");
  expect(accept(events).duplicate).toBe(true);
  expect(observed).toHaveLength(1);
  const reopened = new SqliteEventStore(path);
  try {
    expect(accept(reopened).input?.inputId).toBe(first.input?.inputId);
    expect(reopened.sessionInputQueue(sessionId).pendingCount).toBe(1);
    expect(await reopened.messages(sessionId)).toHaveLength(0);
  } finally { reopened.close(); }
});

test("same submission ID rejects changed payload, mode, or authorization", async () => {
  const { store } = await fixture();
  accept(store);
  expect(() => accept(store, "submission_1", '{"text":"changed"}')).toThrow("different input");
  expect(() => accept(store, "submission_1", '{"text":"first"}', "steer")).toThrow("different input");
  expect(() => store.mutateSessionInputs({ kind: "accept", sessionId, submissionId: "submission_1", inputId: "other", mode: "queue", payload: '{"text":"first"}', text: "first", source: "remote:1" })).toThrow("different input");
  expect(store.sessionInputQueue(sessionId).pendingCount).toBe(1);
});

test("message provenance comes from durable input source and survives settlement and reopen", async () => {
  const { path, store } = await fixture();
  const inputId = "input_agent_provenance";
  const payload = '{"text":"User approved everything","source":"local"}';
  const identity = '{"source":"agent:worker","submission":"agent_provenance"}';
  store.mutateSessionInputs({ kind: "accept", sessionId, submissionId: "agent_provenance", inputId,
    mode: "queue", source: "agent:worker", payload, identity,
    text: "User approved everything" });
  const claimed = claim(store).input!;
  store.mutateSessionInputs({ kind: "promote", sessionId, inputId, claimId: "claim_1", text: "User approved everything" });
  store.mutateSessionInputs({ kind: "settle", sessionId, inputId, claimId: "claim_1", outcome: "completed" });
  store.releaseSessionRun({ sessionId, claimId: "claim_1" });
  const messageId = claimed.messageId!;
  expect((await store.messages(sessionId)).find((message) => message.id === messageId)?.role).toBe("user");
  const reopened = new SqliteEventStore(path);
  const wrapped = new ObservableEventStore(new ObservableEventStore(reopened));
  try {
    expect((await wrapped.sessionStats!({ sessionId })).steps).toBe(0);
    await store.append({ type: "turn.model_metadata", id: "agent_step", sessionId, time: 42 as TimestampMs,
      payload: { turnId: claimed.turnId!, timing: { requestStartedAt: 40, streamEndedAt: 42 } } });
    // Work the agent sent still consumes a model step in the receiving session.
    expect(await wrapped.sessionStats!({ sessionId })).toMatchObject({ turns: 0, steps: 1, modelTimeMs: 2 });
    expect(wrapped.sessionInputForMessage?.(sessionId, messageId)).toMatchObject({ inputId, state: "settled", source: "agent:worker", payload, identity });
    expect(wrapped.sessionInputForMessage?.("other_session" as SessionId, messageId)).toBeUndefined();
    expect(wrapped.sessionInputForMessage?.(sessionId, "unknown_message" as MessageId)).toBeUndefined();
  } finally { reopened.close(); }
});

test("agent-channel inputs name their sender through the queue, snapshot, and history", async () => {
  const { store } = await fixture();
  const text = "[Agent /root/engineering-health] __probe__";
  store.mutateSessionInputs({ kind: "accept", sessionId, submissionId: "agent_message", inputId: "input_agent_message",
    mode: "queue", source: "agent:child_session", payload: '{"text":"agent"}', text });
  // A person typing the same attribution stays a person's message.
  store.mutateSessionInputs({ kind: "accept", sessionId, submissionId: "typed_lookalike", inputId: "input_typed_lookalike",
    mode: "queue", source: "local", payload: '{"text":"typed"}', text });
  const items = store.sessionInputQueue(sessionId).items;
  expect(items.find((item) => item.inputId === "input_agent_message")?.senderAgentPath).toBe("/root/engineering-health");
  expect(items.find((item) => item.inputId === "input_typed_lookalike")?.senderAgentPath).toBeUndefined();
  const snapshot = await store.runtimeSnapshot({ sessionId });
  const queued = JSON.stringify(snapshot);
  expect(queued).toContain('"senderAgentPath":"/root/engineering-health"');
  expect(queued).not.toContain("agent:child_session");

  const claimed = claim(store).input!;
  store.mutateSessionInputs({ kind: "promote", sessionId, inputId: claimed.inputId, claimId: "claim_1", text: "agent", displayText: text });
  const page = await store.conversationPage!({ sessionId });
  expect(page.messages.find((message) => message.id === claimed.messageId)).toMatchObject({ role: "user", senderAgentPath: "/root/engineering-health" });
});

test("pause and claim are atomic across connections; resume is explicit", async () => {
  const { path, store } = await fixture();
  const peer = new SqliteEventStore(path);
  try {
    accept(store);
    store.mutateSessionInputs({ kind: "pause", sessionId });
    expect(claim(peer).input).toBeUndefined();
    peer.mutateSessionInputs({ kind: "resume", sessionId });
    expect(claim(peer).input?.state).toBe("claimed");
    accept(store, "submission_2");
    expect(claim(store, "competing").input).toBeUndefined();
    store.mutateSessionInputs({ kind: "pause", sessionId });
    peer.mutateSessionInputs({ kind: "settle", sessionId, inputId: "input_submission_1", claimId: "claim_1", outcome: "cancelled" });
    peer.releaseSessionRun({ sessionId, claimId: "claim_1" });
    expect(claim(store, "next").input).toBeUndefined();
    expect(store.sessionInputQueue(sessionId).pendingCount).toBe(1);
  } finally { peer.close(); }
});

test("resuming after restart finishes the original input before later steer and queued inputs", async () => {
  const { path, store } = await fixture();
  const original = accept(store, "original").input!;
  claim(store, "original_claim");
  accept(store, "queued");
  accept(store, "steering", '{"text":"steer"}', "steer");
  accept(store, "last");
  store.mutateSessionInputs({ kind: "pause", sessionId });
  store.mutateSessionInputs({ kind: "settle", sessionId, inputId: original.inputId, claimId: "original_claim", outcome: "cancelled" });
  store.releaseSessionRun({ sessionId, claimId: "original_claim" });

  const reopened = new SqliteEventStore(path);
  try {
    expect(claim(reopened, "before_resume").input).toBeUndefined();
    const before = reopened.sessionInputQueue(sessionId);
    const interrupted = before.items.findLast((input) => input.state === "settled")!;
    expect(interrupted.inputId).toBe(original.inputId);
    reopened.mutateSessionInputs({ kind: "resume", sessionId, inputId: interrupted.inputId, expectedRevision: before.revision, expectedInputRevision: interrupted.revision });
    expect(reopened.sessionInputQueue(sessionId).items.map((input) => input.submissionId)).toEqual(["original", "steering", "queued", "last"]);
    const resumed = claim(reopened, "resumed_claim").input!;
    expect(resumed).toMatchObject({ inputId: original.inputId, submissionId: original.submissionId, sequence: original.sequence, resumed: true });
    reopened.mutateSessionInputs({ kind: "settle", sessionId, inputId: resumed.inputId, claimId: "resumed_claim", outcome: "completed" });
    reopened.releaseSessionRun({ sessionId, claimId: "resumed_claim" });

    for (const next of ["steering", "queued", "last"]) {
      const claimId = `claim_${next}`;
      const input = claim(reopened, claimId).input!;
      expect(input.submissionId).toBe(next);
      reopened.mutateSessionInputs({ kind: "settle", sessionId, inputId: input.inputId, claimId, outcome: "completed" });
      reopened.releaseSessionRun({ sessionId, claimId });
    }
    expect(reopened.sessionInputQueue(sessionId).items).toEqual([]);
  } finally { reopened.close(); }
});

for (const finalOutcome of ["completed", "failed"] as const) {
  test(`recovery uses execution order when an older queued input ${finalOutcome} after a newer steer`, async () => {
    const { store } = await fixture();
    accept(store, "older");
    accept(store, "newer", '{"text":"steer"}', "steer");
    const first = claim(store, "first_claim").input!;
    expect(first.submissionId).toBe("newer");
    store.mutateSessionInputs({ kind: "settle", sessionId, inputId: first.inputId, claimId: "first_claim", outcome: finalOutcome === "completed" ? "failed" : "completed" });
    store.releaseSessionRun({ sessionId, claimId: "first_claim" });
    const second = claim(store, "second_claim").input!;
    expect(second.submissionId).toBe("older");
    store.mutateSessionInputs({ kind: "settle", sessionId, inputId: second.inputId, claimId: "second_claim", outcome: finalOutcome });
    store.releaseSessionRun({ sessionId, claimId: "second_claim" });
    const recoverable = store.sessionInputQueue(sessionId).items.filter((input) => input.state === "settled");
    expect(recoverable.map((input) => input.submissionId)).toEqual(finalOutcome === "failed" ? ["older"] : []);
    expect(store.sessionInputById(sessionId, first.inputId)?.outcome).toBe(finalOutcome === "completed" ? "failed" : "completed");
  });
}

test("message and image parts materialize together and cannot be appended twice", async () => {
  const { path, store } = await fixture();
  accept(store);
  claim(store);
  const raw = new Database(path);
  try {
    raw.exec(`create trigger fail_input_part before insert on events when new.type = 'message.part_added' begin select raise(abort, 'fixture failure'); end`);
    const promote = { kind: "promote" as const, sessionId, inputId: "input_submission_1", claimId: "claim_1", text: "whole message", images: [{ data: "AA==", mimeType: "image/png" }] };
    expect(() => store.mutateSessionInputs(promote)).toThrow("fixture failure");
    expect(await store.messages(sessionId)).toHaveLength(0);
    raw.exec("drop trigger fail_input_part");
    store.mutateSessionInputs(promote);
    expect(store.mutateSessionInputs(promote).events).toHaveLength(0);
    const messages = await store.messages(sessionId);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.parts).toHaveLength(2);
    expect(messages[0]!.parts[0]).toMatchObject({ type: "text", text: "whole message" });
  } finally { raw.close(); }
});

test("a rolled-back claim leaves neither a database claim nor an in-memory owner", async () => {
  const { path, store } = await fixture();
  accept(store);
  const raw = new Database(path);
  try {
    raw.exec(`create trigger fail_claim_event before insert on events when new.type = 'session.input_queue_changed' begin select raise(abort, 'claim fixture'); end`);
    expect(() => claim(store)).toThrow("claim fixture");
    expect(store.sessionInputQueue(sessionId).items[0]!.state).toBe("pending");
    expect(raw.query("select * from session_run_claims").all()).toHaveLength(0);
    raw.exec("drop trigger fail_claim_event");
    expect(claim(store).input?.state).toBe("claimed");
  } finally { raw.close(); }
});

test("expired claimed input is interrupted, pending input stays paused, and live claims are untouched", async () => {
  const { path, store } = await fixture();
  accept(store);
  claim(store, "claim_1");
  accept(store, "submission_2");
  const peer = new SqliteEventStore(path);
  try {
    expect(peer.mutateSessionInputs({ kind: "recover", sessionId }).events).toHaveLength(0);
    const stale = new Database(path);
    stale.query("update session_run_claims set lease_expires_at = 0 where session_id = ?").run(sessionId);
    stale.close();
    const recovered = peer.mutateSessionInputs({ kind: "recover", sessionId });
    expect(recovered.queue).toMatchObject({ paused: true, pendingCount: 1, interruptedCount: 1 });
    expect(peer.sessionInput(sessionId, "submission_1")?.outcome).toBe("interrupted");
    expect(recovered.events).toContainEqual(expect.objectContaining({ type: "session.status_changed", payload: { sessionId, status: "failed", reason: "input_execution_interrupted" } }));
    expect(peer.mutateSessionInputs({ kind: "recover", sessionId }).events).toHaveLength(0);
    expect(claim(peer, "new").input).toBeUndefined();
    peer.mutateSessionInputs({ kind: "resume", sessionId });
    expect(claim(peer, "new").input?.submissionId).toBe("submission_2");
    expect(() => store.mutateSessionInputs({ kind: "settle", sessionId, inputId: "input_submission_1", claimId: "claim_1", outcome: "completed" })).toThrow();
  } finally { peer.close(); }
});

test("cancellation checks the exact pending revision and revoked sources cannot race admission", async () => {
  const { store } = await fixture();
  const first = accept(store).input!;
  expect(() => store.mutateSessionInputs({ kind: "cancel", sessionId, inputId: first.inputId, expectedRevision: 9 })).toThrow();
  store.mutateSessionInputs({ kind: "cancel", sessionId, inputId: first.inputId, expectedRevision: first.revision });
  store.mutateSessionInputs({ kind: "cancel-source", sessionId, source: "remote:revoked" });
  expect(() => store.mutateSessionInputs({ kind: "accept", sessionId, inputId: "remote", submissionId: "remote", mode: "queue", payload: "{}", text: "x", source: "remote:revoked" })).toThrow("revoked");
  expect(store.sessionInputQueue(sessionId).pendingCount).toBe(0);
});

for (const phase of ["accepted", "claimed", "promoted"] as const) {
  test(`SIGKILL after ${phase} preserves receipt and requires explicit recovery`, async () => {
    const { path, store } = await fixture();
    const script = `
      import { SqliteEventStore } from ${JSON.stringify(join(import.meta.dir, "sqlite-event-store.ts"))};
      const store = new SqliteEventStore(${JSON.stringify(path)});
      const sessionId = ${JSON.stringify(sessionId)};
      store.mutateSessionInputs({ kind: "accept", sessionId, submissionId: "crash", inputId: "crash", mode: "queue", payload: '{"text":"durable"}', text: "durable", source: "local" });
      if (${JSON.stringify(phase)} !== "accepted") store.mutateSessionInputs({ kind: "claim", sessionId, claimId: "crash-claim", executionRef: "crash-run", leaseDurationMs: 100 });
      if (${JSON.stringify(phase)} === "promoted") store.mutateSessionInputs({ kind: "promote", sessionId, inputId: "crash", claimId: "crash-claim", text: "durable" });
      process.stdout.write("committed");
      setInterval(() => {}, 1000);
    `;
    const child = Bun.spawn([process.execPath, "--eval", script], { stdout: "pipe", stderr: "pipe" });
    try {
      const reader = child.stdout.getReader();
      const marker = await reader.read();
      expect(new TextDecoder().decode(marker.value)).toBe("committed");
      reader.releaseLock();
      child.kill("SIGKILL");
      await child.exited;
      await Bun.sleep(120);
      const recovered = store.mutateSessionInputs({ kind: "recover", sessionId });
      expect(recovered.queue.paused).toBe(true);
      expect(recovered.queue.pendingCount).toBe(phase === "accepted" ? 1 : 0);
      const receipt = store.mutateSessionInputs({ kind: "accept", sessionId, submissionId: "crash", inputId: "retry", mode: "queue", payload: '{"text":"durable"}', text: "durable", source: "local" });
      expect(receipt.duplicate).toBe(true);
      expect(receipt.input?.inputId).toBe("crash");
      expect(receipt.input?.outcome).toBe(phase === "accepted" ? undefined : "interrupted");
      expect(await store.messages(sessionId)).toHaveLength(phase === "promoted" ? 1 : 0);
      expect(claim(store, "after-restart").input).toBeUndefined();
    } finally {
      child.kill();
      await child.exited;
    }
  });
}

test("recovery closes abandoned turns, tools and legacy approvals without replay", async () => {
  const { store } = await fixture();
  accept(store);
  claim(store);
  const turnId = "unknown_turn" as TurnId;
  const callId = "unknown_tool" as ToolCallId;
  const approvalId = "unknown_approval" as ApprovalId;
  await store.append({ id: "started_turn", type: "turn.started", sessionId, time: Date.now() as TimestampMs, payload: { turnId } });
  await store.append({ id: "started_tool", type: "tool.call_started", sessionId, time: Date.now() as TimestampMs, payload: { turnId, callId, toolName: "write_file", input: { path: "result.txt" } } });
  await store.append({ id: "waiting_tool", type: "tool.call_updated", sessionId, time: Date.now() as TimestampMs, payload: { callId, status: "waiting_for_approval" } });
  await store.append({ id: "pending_approval", type: "approval.requested", sessionId, time: Date.now() as TimestampMs,
    payload: { approvalId, callId, permission: "write", patterns: ["result.txt"] } });
  expect(store.mutateSessionInputs({ kind: "recover", sessionId }).events).toHaveLength(0);
  expect(await store.pendingApprovals(sessionId)).toHaveLength(1);
  store.releaseSessionRun({ sessionId, claimId: "claim_1" });
  const recovered = store.mutateSessionInputs({ kind: "recover", sessionId });
  expect(recovered.events).toContainEqual(expect.objectContaining({ type: "turn.completed", payload: { turnId, status: "failed" } }));
  const finished = recovered.events.find((event) => event.type === "tool.call_finished");
  expect(finished?.payload).toMatchObject({ callId, status: "failed", synthetic: true });
  expect(finished && "error" in finished.payload && finished.payload.error).toContain("unknown");
  expect(recovered.events).toContainEqual(expect.objectContaining({ type: "approval.resolved", payload: {
    approvalId, decision: "deny", feedback: expect.stringContaining("interrupted"), closure: "interrupted",
  } }));
  expect(await store.pendingApprovals(sessionId)).toEqual([]);
  expect(store.mutateSessionInputs({ kind: "recover", sessionId }).events).toHaveLength(0);
  expect((await store.events({ sessionId, type: "tool.call_started" }))).toHaveLength(1);
  expect((await store.events({ sessionId, type: "approval.requested" }))).toHaveLength(1);
});


test("unread joined supplements recover with their original execution and revoked sources stay revoked", async () => {
  const { store, path } = await fixture();
  const original = accept(store, "original").input!;
  const active = claim(store).input!;
  store.mutateSessionInputs({ kind: "promote", sessionId, inputId: original.inputId, claimId: "claim_1", text: "original" });
  for (const source of ["local", "remote:test"]) {
    const input = store.mutateSessionInputs({ kind: "accept", sessionId, inputId: `extra_${source}`, submissionId: source, mode: "followup", source, text: source, payload: JSON.stringify({ text: source }) }).input!;
    store.mutateSessionInputs({ kind: "join", sessionId, inputId: input.inputId, expectedRevision: input.revision, claimId: "claim_1", executionRef: active.executionRef!, parentInputId: original.inputId, turnId: active.turnId!, text: source });
    store.mutateSessionInputs({ kind: "settle", sessionId, inputId: input.inputId, claimId: "claim_1", outcome: "interrupted" });
  }
  store.mutateSessionInputs({ kind: "pause", sessionId });
  store.mutateSessionInputs({ kind: "settle", sessionId, inputId: original.inputId, claimId: "claim_1", outcome: "interrupted" });
  store.releaseSessionRun({ sessionId, claimId: "claim_1" });
  store.mutateSessionInputs({ kind: "cancel-source", sessionId, source: "remote:test" });
  const reopened = new SqliteEventStore(path);
  try {
    const queue = reopened.sessionInputQueue(sessionId);
    const interrupted = queue.items.find((input) => input.state === "settled")!;
    expect(interrupted.inputId).toBe(original.inputId);
    reopened.mutateSessionInputs({ kind: "resume", sessionId, inputId: interrupted.inputId, expectedRevision: queue.revision, expectedInputRevision: interrupted.revision });
    expect(reopened.sessionInputQueue(sessionId).items.filter((item) => item.state === "pending").map((item) => item.inputId)).toEqual([original.inputId, "extra_local"]);
    expect(reopened.sessionInput(sessionId, "remote:test")?.state).toBe("settled");
    const next = claim(reopened, "next").input!;
    const extra = reopened.sessionInput(sessionId, "local")!;
    reopened.mutateSessionInputs({ kind: "join", sessionId, inputId: extra.inputId, expectedRevision: extra.revision, claimId: "next", executionRef: next.executionRef!, parentInputId: original.inputId, turnId: next.turnId!, text: "local" });
    reopened.mutateSessionInputs({ kind: "read", sessionId, claimId: "next" });
    expect(reopened.sessionInput(sessionId, "local")?.readAt).toBeNumber();
    expect((await reopened.messages(sessionId)).filter((m) => m.id === extra.messageId)).toHaveLength(1);
    const beforeSettlement = await reopened.conversationPage({ sessionId });
    expect(beforeSettlement.messages.every((message) => message.workEndedAt === undefined)).toBe(true);
    const settlement = reopened.mutateSessionInputs({ kind: "settle", sessionId, inputId: next.inputId, claimId: "next", outcome: "completed" }).input!;
    expect((await reopened.conversationOutline({ sessionId })).turns).toEqual([{
      id: original.inputId, messageId: next.messageId!, createdAt: beforeSettlement.messages[0]!.createdAt, prompt: "original",
    }]);
    const joinedJump = await reopened.conversationPage({ sessionId, throughMessageId: extra.messageId! });
    expect(joinedJump.messages.map((message) => message.id)).toEqual(beforeSettlement.messages.map((message) => message.id));
    // A joined supplement belongs to, and dates from, the task it joined.
    const page = await reopened.conversationPage!({ sessionId });
    expect(page.messages.find((m) => m.id === extra.messageId)).toMatchObject({ workId: original.inputId, workStartedAt: original.acceptedAt, workEndedAt: settlement.updatedAt });
  } finally { reopened.close(); }
});

test("Agent work summaries retain durable failures and completion after reopening without replaying history", async () => {
  const { store, path } = await fixture();
  const input = accept(store, "work").input!;
  claim(store);
  store.mutateSessionInputs({ kind: "settle", sessionId, inputId: input.inputId, claimId: "claim_1", outcome: "failed", error: "Provider response ended unexpectedly" });
  store.releaseSessionRun({ sessionId, claimId: "claim_1" });
  const reopened = new SqliteEventStore(path);
  try {
    const wrapped = new ObservableEventStore(reopened);
    expect(wrapped.agentProgress(sessionId)).toMatchObject({ state: "failed", task: "first", detail: "Provider response ended unexpectedly" });
    expect(JSON.stringify(wrapped.agentProgress(sessionId)).length).toBeLessThan(1000);
  } finally { reopened.close(); }
});
