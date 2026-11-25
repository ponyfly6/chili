import { afterEach, expect, test } from "bun:test";
import { RuntimeService, type AgentRunner, type RunTurnInput, type RunTurnResult } from "@chili/core";
import type { RuntimeCommandNode, SessionId, TimestampMs } from "@chili/protocol";
import { HttpRuntimeClient, reduceRuntimeEvents } from "@chili/sdk";
import { ObservableEventStore, SqliteEventStore } from "@chili/store";
import { createRuntimeHttpHandler, type RuntimeHttpHandlerOptions } from "./runtime-http.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const sessionId = "http_durable" as SessionId;
async function fixture(commands?: RuntimeHttpHandlerOptions["commands"]) {
  const sqlite = new SqliteEventStore(":memory:");
  const store = new ObservableEventStore(sqlite);
  const turns: RunTurnInput[] = [];
  const runner: AgentRunner = {
    createSession: async () => sessionId,
    appendUserMessage: async () => { throw new Error("Expected durable promotion"); },
    runTurn: async (input) => {
      turns.push(input);
      return new Promise<RunTurnResult>((resolve) => {
        const stopped = () => resolve({ status: "cancelled", turnId: input.turnId!, error: new Error("stopped") });
        if (input.signal?.aborted) stopped();
        else input.signal?.addEventListener("abort", stopped, { once: true });
      });
    },
  };
  const service = new RuntimeService({ runtime: runner, store, cwd: process.cwd() });
  await store.append({ type: "session.created", id: crypto.randomUUID(), sessionId, time: Date.now() as TimestampMs, payload: { sessionId, cwd: process.cwd() } });
  const handler = createRuntimeHttpHandler({ service, store, ...(commands ? { commands } : {}) });
  const client = new HttpRuntimeClient({ baseUrl: "http://test", fetch: ((input, init) => handler(new Request(input, init))) as typeof fetch });
  const post = (action: string, body: unknown) => handler(new Request(`http://test/sessions/${sessionId}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  cleanup.push(async () => { await service.shutdown(); await sqlite.flushInputMirrors(); sqlite.close(); });
  return { service, sqlite, client, post, turns };
}
async function until(predicate: () => boolean) {
  for (let index = 0; index < 500; index++) { if (predicate()) return; await Bun.sleep(2); }
  throw new Error("Runtime did not enter expected state");
}

test("HTTP acknowledges committed receipts, SDK retries deduplicate and changed content conflicts", async () => {
  const { client, sqlite } = await fixture();
  await client.interruptSession({ sessionId });
  const request = { sessionId, text: "saved before response", mode: "queue" as const, submissionId: "stable" };
  const receipt = await client.submitPromptAsync(request);
  expect(receipt.input?.state).toBe("pending");
  expect(sqlite.sessionInput(sessionId, "stable")?.payload).toContain(request.text);
  const retry = await client.submitPromptAsync(request);
  expect(retry.input?.inputId).toBe(receipt.input?.inputId);
  expect(await client.inputQueue({ sessionId })).toMatchObject({ paused: true, pendingCount: 1 });
  expect((await client.getInput({ sessionId, submissionId: "stable" }))?.inputId).toBe(receipt.input?.inputId);
  await expect(client.submitPromptAsync({ ...request, text: "changed" })).rejects.toMatchObject({ status: 409 });
});

test("invalid synchronous modes and submission IDs return 400 without accepting work", async () => {
  const { post, sqlite } = await fixture();
  expect((await post("prompt", { text: "no", mode: "queue", submissionId: "sync" })).status).toBe(400);
  expect((await post("prompt_async", { text: "no", submissionId: "has space" })).status).toBe(400);
  expect(sqlite.sessionInputQueue(sessionId).items).toHaveLength(0);
});

test("command retries return original accepted expansion and preserve command tool restrictions", async () => {
  let calls = 0;
  const command = { id: "prompt.review", path: "/review" } as RuntimeCommandNode;
  const { post, sqlite } = await fixture({
    list: async () => ({ roots: [], diagnostics: [] }),
    reload: async () => ({ roots: [], diagnostics: [] }),
    run: async () => ({ prompt: `expanded ${++calls}`, command, metadata: { commandId: "prompt.review", commandPath: "/review", source: "project", allowedTools: ["read_file"] } }),
  });
  const body = { commandId: "prompt.review", submissionId: "command-request", mode: "queue", args: "src" };
  expect((await post("command_async", body)).status).toBe(202);
  expect((await post("command_async", body)).status).toBe(202);
  expect(calls).toBe(1);
  expect(JSON.parse(sqlite.sessionInput(sessionId, "command-request")!.payload)).toMatchObject({ text: "expanded 1", toolPolicy: { allowedTools: ["read_file"] } });
  expect((await post("command_async", { ...body, args: "different" })).status).toBe(409);
  expect(calls).toBe(1);
});

test("HTTP resumes a paused durable input queue explicitly", async () => {
  const { client, service, turns } = await fixture();
  await client.interruptSession({ sessionId });
  await client.submitPromptAsync({ sessionId, text: "finish", mode: "queue", submissionId: "resume-input" });
  expect(service.inputQueue(sessionId).paused).toBe(true);
  expect(turns).toHaveLength(0);
  await client.resumeInputs({ sessionId });
  await until(() => turns.length === 1);
  expect(service.inputQueue(sessionId).paused).toBe(false);
  await client.interruptSession({ sessionId });
  await until(() => !service.isRunning(sessionId));
  expect(service.inputQueue(sessionId).paused).toBe(true);
});

test("HTTP and SDK fork an idle root, validate titles and propagate lifecycle errors", async () => {
  const { client, post, service } = await fixture();
  const response = await post("fork", undefined);
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ status: "active", title: `${process.cwd().split("/").at(-1)} · 分支` });
  const fork = await client.forkSession({ sessionId, title: "  alternate   ending  " });
  expect(fork).toMatchObject({ cwd: process.cwd(), title: "alternate ending", status: "active" });
  expect(fork.id).not.toBe(sessionId);
  const replay = reduceRuntimeEvents(await client.sessionEvents({ sessionId: fork.id }));
  expect(replay.sessions[fork.id]?.sourceSessionId).toBe(sessionId);
  for (const body of [{ title: null }, { title: "  " }, { title: "x".repeat(121) }, { cwd: "/elsewhere" }]) {
    expect((await post("fork", body)).status).toBe(400);
  }
  await client.interruptSession({ sessionId });
  await client.submitPromptAsync({ sessionId, text: "later", mode: "queue" });
  await expect(client.forkSession({ sessionId })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("before forking") });
  await service.archiveSession(fork.id);
  await expect(client.forkSession({ sessionId: fork.id })).rejects.toMatchObject({ status: 409 });
  await service.deleteSession(fork.id);
  await expect(client.forkSession({ sessionId: fork.id })).rejects.toMatchObject({ status: 404 });
});

test("HTTP rejects runtime-only provenance and notice IDs while accepting identical user text", async () => {
  const { post, client } = await fixture();
  const text = "Background process process_fake (test) exited with code 0 after 1 ms.";
  for (const inputSource of ["notice:process:process_fake", "agent:sender"]) {
    expect((await post("prompt_async", { text, inputSource })).status).toBe(400);
    expect((await post("cancel_input_source", { source: inputSource })).status).toBe(400);
  }
  expect((await post("prompt_async", { text, submissionId: "notice:process:process_fake" })).status).toBe(400);
  await client.interruptSession({ sessionId });
  const receipt = await client.submitPromptAsync({ sessionId, text, inputSource: "remote:device", mode: "queue" });
  expect(receipt.input?.notice).toBeUndefined();
});

test("client process stops round-trip a scoped ID and a session-wide stop through the HTTP routes", async () => {
  const { client, service } = await fixture();
  const calls: string[][] = [];
  service.stopProcess = async (id, processId) => { calls.push([id, processId]); return false; };
  service.stopSessionProcesses = async (id) => { calls.push([id]); return true; };
  expect(await client.stopProcess({ sessionId, processId: "job/1" })).toEqual({ stopped: false });
  expect(await client.stopSessionProcesses({ sessionId })).toEqual({ stopped: true });
  expect(calls).toEqual([[sessionId, "job/1"], [sessionId]]);
});
