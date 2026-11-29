import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { ObservableEventStore, SqliteEventStore } from "@chili/store";
import type { ChiliEvent, MessageId, PartId, SessionId, TimestampMs } from "@chili/protocol";
import { eventStream, type EventStreamOptions } from "./event-stream.js";

const sessionId = "session_streaming" as SessionId;
const messageId = "message_streaming" as MessageId;
const partId = "part_streaming" as PartId;

async function fixture(path = ":memory:") {
  const base = new SqliteEventStore(path);
  const store = new ObservableEventStore(base);
  await store.appendMany([
    { id: "created_session", type: "session.created", sessionId, time: 1 as TimestampMs, payload: { sessionId, cwd: "/repo" } },
    { id: "created_message", type: "message.created", sessionId, time: 2 as TimestampMs, payload: { messageId, role: "assistant" } },
  ]);
  const options: EventStreamOptions = {
    store, request: new Request("http://chili.test/events"), sessionId, afterEventId: "created_message",
    maxBacklogEvents: 5_000, maxBufferedBytes: 4_000_000, maxTransientBytes: 256_000,
    maxPageBytes: 256_000, pollIntervalMs: 10_000, stallTimeoutMs: 1_000,
  };
  return { base, store, options };
}

function delta(id: string, text: string, offset: number): ChiliEvent {
  return { id, type: "message.part_stream_delta", sessionId, time: 3 as TimestampMs,
    payload: { messageId, partId, partType: "text", delta: text, offset, ordinal: 0 } };
}

async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<{ text: string; event: ChiliEvent }> {
  const result = await reader.read();
  if (result.done) throw new Error("SSE ended before expected event");
  const text = new TextDecoder().decode(result.value);
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  if (!data) throw new Error(`Missing SSE event data: ${text}`);
  return { text, event: JSON.parse(data.slice(6)) as ChiliEvent };
}

test("SSE reconnect captures full active text before waiting for the replay boundary", async () => {
  const { base, store, options } = await fixture();
  try {
    await store.append(delta("delta_before_connect", "hello", 0));
    const readBoundary = base.eventReplayBoundary.bind(base);
    base.eventReplayBoundary = async (query) => {
      await store.append(delta("delta_during_boundary", " world", 5));
      return readBoundary(query);
    };
    const response = await eventStream(options);
    const reader = response.body!.getReader();
    try {
      const first = await readFrame(reader);
      expect(first.event).toMatchObject({ type: "message.part_stream_snapshot", payload: { part: { text: "hello", ordinal: 0 } } });
      expect(first.text).not.toContain("id: ");
      expect((await readFrame(reader)).event).toMatchObject({ type: "message.part_stream_delta", payload: { offset: 5, delta: " world" } });
    } finally { await reader.cancel(); }
  } finally { base.close(); }
});

test("full active bootstrap has a separate budget from incremental output", async () => {
  const { base, store, options } = await fixture();
  try {
    const text = "x".repeat(300_000);
    await store.append(delta("long_active", text, 0));
    const response = await eventStream(options);
    const reader = response.body!.getReader();
    try {
      expect((await readFrame(reader)).event).toMatchObject({ type: "message.part_stream_snapshot", payload: { part: { text } } });
    } finally { await reader.cancel(); }
  } finally { base.close(); }
});

test("a commit during replay precedes the captured active prefix without changing its cursor", async () => {
  const { base, store, options } = await fixture();
  try {
    await store.append(delta("before_commit", "prefix", 0));
    const readBoundary = base.eventReplayBoundary.bind(base);
    base.eventReplayBoundary = async (query) => {
      await store.append({ id: "committed", type: "message.part_committed", sessionId, time: 4 as TimestampMs,
        payload: { messageId, part: { id: partId, messageId, sessionId, type: "text", text: "prefix final", completion: "completed" } } });
      return readBoundary(query);
    };
    const reader = (await eventStream(options)).body!.getReader();
    try {
      const committed = await readFrame(reader);
      expect(committed.event.type).toBe("message.part_committed");
      expect(committed.text).toContain("id: committed\n");
      const active = await readFrame(reader);
      expect(active.event).toMatchObject({ type: "message.part_stream_snapshot", payload: { part: { text: "prefix" } } });
      expect(active.text).not.toContain("id: ");
    } finally { await reader.cancel(); }
  } finally { base.close(); }
});

test("oversized active bootstrap requests resync instead of silently dropping current text", async () => {
  const { base, store, options } = await fixture();
  try {
    await store.append(delta("oversized_active", "x".repeat(2_000), 0));
    const reader = (await eventStream({ ...options, maxBufferedBytes: 1_024 })).body!.getReader();
    try {
      const frame = await readFrame(reader);
      expect(frame.text).toContain("event: chili.resync\n");
      expect(frame.event).toMatchObject({ reason: "event_transport_limit", afterEventId: "created_message" });
      expect((await reader.read()).done).toBe(true);
    } finally { await reader.cancel(); }
  } finally { base.close(); }
});

test("process reconnect replaces stale handles and live events leave the durable cursor intact", async () => {
  const { applyRuntimeEvent, createRuntimeView, runtimeSessionProcesses } = await import("@chili/sdk");
  const { parseChiliEvent } = await import("@chili/protocol");
  const { base, options } = await fixture();
  const process = { sessionId, processId: "p", command: "build", cwd: "/repo", startedAt: 10, status: "running" } as const;
  const view = createRuntimeView();
  const start = { type: "process.started", sessionId, id: "start", time: 10 as TimestampMs, payload: process } as const;
  applyRuntimeEvent(view, start);
  view.lastEventId = "created_message";
  const store = new ObservableEventStore(base, { sessionProcesses: () => [] });
  const reader = (await eventStream({ ...options, store })).body!.getReader();
  try {
    const apply = async () => {
      const { event, text } = await readFrame(reader);
      expect(text).not.toStartWith("id:");
      applyRuntimeEvent(view, parseChiliEvent(event));
      expect(view.lastEventId).toBe("created_message");
    };
    await apply();
    expect(runtimeSessionProcesses(view, sessionId)).toEqual([]);
    store.publishProcessEvent(start);
    await apply();
    expect(runtimeSessionProcesses(view, sessionId)).toEqual([process]);
    store.publishProcessEvent({ type: "process.settled", sessionId, time: 11 as TimestampMs, id: "settled",
      payload: { ...process, finishedAt: 11, status: "failed" } });
    await apply();
    expect(runtimeSessionProcesses(view, sessionId)).toEqual([{ ...process, finishedAt: 11, status: "failed" }]);
  } finally { await reader.cancel(); base.close(); }
});

test("idle SSE backs off cross-process reads and local commits still wake immediately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-sse-poll-"));
  const path = join(dir, "events.sqlite");
  const { base, store, options } = await fixture(path);
  const peer = new SqliteEventStore(path);
  const intervals = spyOn(globalThis, "setInterval");
  const reads = spyOn(store, "events");
  const reader = (await eventStream({ ...options, pollIntervalMs: 10, maxPollIntervalMs: 80 })).body!.getReader();
  try {
    expect(intervals.mock.calls.some((call) => call[1] === 30_000)).toBe(true);
    await Bun.sleep(120);
    // Bootstrap, then roughly 10, 30, 70 ms. Fixed 10 ms polling would read over ten times.
    expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(5);
    await store.append({ id: "local", sessionId, time: 4 as TimestampMs, type: "session.renamed", payload: { sessionId, title: "local" } });
    expect((await readFrame(reader)).event.id).toBe("local");
    await peer.append({ id: "external", sessionId, time: 5 as TimestampMs, type: "session.renamed", payload: { sessionId, title: "external" } });
    expect((await readFrame(reader)).event.id).toBe("external");
    await reader.cancel();
    const stopped = reads.mock.calls.length;
    await Bun.sleep(90);
    expect(reads.mock.calls.length).toBe(stopped);
  } finally {
    intervals.mockRestore();
    await reader.cancel();
    peer.close();
    base.close();
    await rm(dir, { recursive: true, force: true });
  }
});
