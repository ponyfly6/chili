import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessagePart, SessionId } from "@chili/protocol";
import { SqliteEventStore } from "@chili/store";
import { CodexApiResponsesModel, ProviderBackpressureCoordinator } from "@chili/providers";
import { createReadFileTool, createWriteFileTool, InMemoryToolRegistry, ToolExecutor } from "@chili/tools";
import type { ModelRouter, ModelStreamEvent, ModelStreamInput } from "./runtime.js";
import { RuntimeService } from "./runtime-service.js";
import { SingleAgentRuntime, type SingleAgentRuntimeOptions } from "./single-agent-runtime.js";

const fixtures: Array<{ cwd: string; store: SqliteEventStore; service: RuntimeService }> = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.service.shutdown();
    fixture.store.close();
    await rm(fixture.cwd, { recursive: true, force: true });
  }
});

async function fixture(model: ModelRouter, options: Pick<SingleAgentRuntimeOptions, "contextBudget"> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "chili-runtime-reliability-"));
  const store = new SqliteEventStore(":memory:");
  const registry = new InMemoryToolRegistry();
  registry.register(createReadFileTool());
  registry.register(createWriteFileTool());
  const runtime = new SingleAgentRuntime({
    store, model, toolRegistry: registry, ...options,
    retryPolicy: { maxAttempts: 2, initialDelayMs: 0 },
    toolExecutor: new ToolExecutor({ registry, events: { publish: (event) => store.append(event) }, gate: { review: async () => ({ decision: "allow" }) } }),
  });
  const service = new RuntimeService({ runtime, store, cwd, maxTurns: 8 });
  fixtures.push({ cwd, store, service });
  const session = await service.createSession({ cwd });
  return { cwd, store, registry, runtime, service, sessionId: session.sessionId };
}

function text(input: ModelStreamInput): string {
  return input.messages.flatMap((message) => message.parts).filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

function transientFailure(): Error { return Object.assign(new Error("connection reset"), { code: "ECONNRESET" }); }

async function parts(store: SqliteEventStore, sessionId: SessionId): Promise<MessagePart[]> {
  return (await store.messages(sessionId)).flatMap((message) => message.parts);
}

for (const invalidFirst of [false, true]) {
  test(`a failing out-of-workspace read fails independently when invalidFirst=${invalidFirst}`, async () => {
    let requests = 0;
    const f = await fixture({
      async *stream(input): AsyncIterable<ModelStreamEvent> {
        if (++requests === 1) {
          const paths = ["valid.txt", "../outside.txt"];
          if (invalidFirst) paths.reverse();
          for (const filePath of paths) yield { type: "tool_call", name: "read", input: { filePath } };
          yield { type: "finish", reason: "tool_use" };
        } else {
          const results = input.messages.flatMap((message) => message.parts).filter((part) => part.type === "tool_result");
          expect(results).toHaveLength(2);
          expect(results.some((part) => part.output === "valid evidence" && !part.error)).toBe(true);
          // Whole-disk reads are allowed (design §3.2); this outside file simply does not exist.
          expect(results.some((part) => part.error?.includes("no such file"))).toBe(true);
          yield { type: "text_delta", text: "Used the valid evidence and reported the invalid path." };
          yield { type: "finish", reason: "stop" };
        }
      },
    });
    await writeFile(join(f.cwd, "valid.txt"), "valid evidence");
    const result = await f.service.submitPrompt({ sessionId: f.sessionId, text: "Read both files" });
    expect(result.status).toBe("completed");
    expect(requests).toBe(2);
    expect((await f.store.events({ sessionId: f.sessionId, type: "tool.call_finished" })).map((event) => (event.payload as { status: string }).status).sort()).toEqual(["completed", "failed"]);
    expect((await parts(f.store, f.sessionId)).filter((part) => part.type === "text").some((part) => part.text.includes("Model request failed"))).toBe(false);
  });
}

for (const failure of ["symlink", "not_directory", "protected_metadata"] as const) {
  test(`resource preparation isolates ${failure} from a valid sibling`, async () => {
    const f = await fixture({
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { type: "tool_call", name: "read", input: { filePath: "valid.txt" } };
        yield failure === "protected_metadata"
          ? { type: "tool_call", name: "write", input: { filePath: ".git/config", content: "must not write" } }
          : { type: "tool_call", name: "read", input: { filePath: failure === "symlink" ? "escape" : "valid.txt/child" } };
        yield { type: "finish", reason: "tool_use" };
      },
    });
    await writeFile(join(f.cwd, "valid.txt"), "sibling result");
    if (failure === "symlink") await symlink(tmpdir(), join(f.cwd, "escape"));
    if (failure === "protected_metadata") await mkdir(join(f.cwd, ".git"));
    const result = await f.runtime.runTurn({ sessionId: f.sessionId, cwd: f.cwd });
    expect(result.status).toBe("completed");
    const results = (await parts(f.store, f.sessionId)).filter((part) => part.type === "tool_result");
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ output: "sibling result" });
    expect(results[1]?.error).toBeTruthy();
  });
}

test("an internal preparation fault still terminates the turn", async () => {
  let executed = 0;
  const f = await fixture({
    async *stream(): AsyncIterable<ModelStreamEvent> {
      yield { type: "tool_call", name: "internal_failure", input: {} };
      yield { type: "finish", reason: "tool_use" };
    },
  });
  f.registry.register({
    name: "internal_failure", description: "Test an internal invariant", risk: "read", inputSchema: { type: "object" }, resources: () => false,
    prepareInput() { throw new Error("broken preparation invariant"); },
    execute: async () => { executed++; return { title: "unexpected", output: "unexpected" }; },
  });
  const result = await f.runtime.runTurn({ sessionId: f.sessionId, cwd: f.cwd });
  expect(result.status).toBe("failed");
  if (result.status !== "completed") expect(result.error.message).toBe("broken preparation invariant");
  expect(executed).toBe(0);
});

test("cancellation during preparation remains cancellation and does not dispatch queued siblings", async () => {
  const controller = new AbortController();
  let executed = 0;
  const f = await fixture({
    async *stream(): AsyncIterable<ModelStreamEvent> {
      for (const stop of [false, true]) yield { type: "tool_call", name: "prepared", input: { stop } };
      yield { type: "finish", reason: "tool_use" };
    },
  });
  f.registry.register({
    name: "prepared", description: "Test cancellation", risk: "read", inputSchema: { type: "object" }, resources: () => false, isConcurrencySafe: true,
    prepareInput(input: { stop: boolean }) {
      if (input.stop) {
        controller.abort();
        throw Object.assign(new Error("target unavailable"), { code: "ENOENT" });
      }
      return input;
    },
    execute: async () => { executed++; return { title: "unexpected", output: "unexpected" }; },
  });
  const result = await f.runtime.runTurn({ sessionId: f.sessionId, cwd: f.cwd, signal: controller.signal });
  expect(result.status).toBe("cancelled");
  expect(executed).toBe(0);
});

test("a transient partial stream continues from persisted history with a fresh prepared request", async () => {
  let requests = 0;
  const f = await fixture({
    async *stream(input): AsyncIterable<ModelStreamEvent> {
      yield { type: "metadata", usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } };
      if (++requests === 1) {
        yield { type: "text_delta", text: "Saved partial progress" };
        throw transientFailure();
      }
      expect(text(input)).toContain("Saved partial progress");
      expect(input.contextualUser?.join("\n")).toContain("partial response is not a completed answer");
      yield { type: "text_delta", text: "Completed after reconnection" };
      yield { type: "finish", reason: "stop" };
    },
  });
  const result = await f.service.submitPrompt({ sessionId: f.sessionId, text: "Continue the task" });
  expect(result.status).toBe("completed");
  expect(requests).toBe(2);
  expect(result.turns[0]?.usage).toMatchObject({ inputTokens: 4, outputTokens: 6, totalTokens: 10 });
  const messages = await f.store.messages(f.sessionId);
  expect(messages.filter((message) => message.role === "assistant")).toHaveLength(2);
  expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "text" && part.completion === "failed")).toMatchObject([{ text: "Saved partial progress" }]);
  const prepared = await f.store.events({ sessionId: f.sessionId, type: "model.request_prepared" });
  expect(prepared).toHaveLength(2);
  expect((prepared[0]?.payload as { contentVersion: string }).contentVersion).not.toBe((prepared[1]?.payload as { contentVersion: string }).contentVersion);
  expect(prepared[1]?.payload).toMatchObject({ attempt: 2 });
  expect(JSON.stringify(prepared[1]?.payload)).toContain("Saved partial progress");
});

for (const partialOutput of [false, true]) {
  test(`a stream closing without finish recovers when partialOutput=${partialOutput}`, async () => {
    let requests = 0;
    const f = await fixture({ async *stream(input): AsyncIterable<ModelStreamEvent> {
      if (++requests === 1) {
        if (partialOutput) yield { type: "text_delta", text: "Saved before EOF" };
        return;
      }
      if (partialOutput) expect(text(input)).toContain("Saved before EOF");
      yield { type: "text_delta", text: "Completed after EOF" };
      yield { type: "finish", reason: "stop" };
    } });
    expect((await f.service.submitPrompt({ sessionId: f.sessionId, text: "Continue the task" })).status).toBe("completed");
    expect(requests).toBe(2);
    expect(await f.store.events({ sessionId: f.sessionId, type: "turn.retry_scheduled" })).toHaveLength(1);
    const messages = await f.store.messages(f.sessionId);
    expect(messages.filter((message) => message.role === "assistant")).toHaveLength(partialOutput ? 2 : 1);
    expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "text" && part.completion === "failed")).toHaveLength(partialOutput ? 1 : 0);
    if (partialOutput) expect(await f.store.events({ sessionId: f.sessionId, type: "model.request_prepared" })).toHaveLength(2);
  });
}

test("recovery never executes a completed-but-undispatched call from a failed response", async () => {
  let requests = 0;
  let effects = 0;
  const f = await fixture({
    async *stream(input): AsyncIterable<ModelStreamEvent> {
      requests++;
      if (requests <= 2) {
        if (requests === 2) {
          expect(effects).toBe(0);
          expect(input.messages.flatMap((message) => message.parts).some((part) => part.type === "tool_result" && part.error)).toBe(true);
        }
        yield { type: "tool_call_start", toolCallId: "provider_reused_id", name: "effect" };
        yield { type: "tool_call_end", toolCallId: "provider_reused_id", name: "effect", input: {} };
        if (requests === 1) throw transientFailure();
        yield { type: "finish", reason: "tool_use" };
      } else {
        yield { type: "text_delta", text: "done" };
        yield { type: "finish", reason: "stop" };
      }
    },
  });
  f.registry.register({ name: "effect", description: "Count side effects", risk: "write", inputSchema: { type: "object" }, resources: () => false,
    execute: async () => { effects++; return { title: "done", output: "effect completed" }; } });
  expect((await f.service.submitPrompt({ sessionId: f.sessionId, text: "Do it once" })).status).toBe("completed");
  expect(effects).toBe(1);
  expect(requests).toBe(3);
  expect((await f.store.events({ sessionId: f.sessionId, type: "tool.call_finished" })).map((event) => (event.payload as { status: string }).status)).toEqual(["failed", "completed"]);
});

test("recovery preserves previously completed side effects without replaying them", async () => {
  let requests = 0;
  let effects = 0;
  const f = await fixture({
    async *stream(input): AsyncIterable<ModelStreamEvent> {
      requests++;
      if (requests === 1) {
        yield { type: "tool_call", name: "effect", input: {} };
        yield { type: "finish", reason: "tool_use" };
      } else if (requests === 2) {
        yield { type: "text_delta", text: "The change was applied." };
        throw transientFailure();
      } else {
        expect(input.messages.flatMap((message) => message.parts).filter((part) => part.type === "tool_result" && part.output === "effect completed")).toHaveLength(1);
        expect(effects).toBe(1);
        yield { type: "text_delta", text: "Verified the existing change." };
        yield { type: "finish", reason: "stop" };
      }
    },
  });
  f.registry.register({ name: "effect", description: "Count side effects", risk: "write", inputSchema: { type: "object" }, resources: () => false,
    execute: async () => { effects++; return { title: "done", output: "effect completed" }; } });
  expect((await f.service.submitPrompt({ sessionId: f.sessionId, text: "Apply a change" })).status).toBe("completed");
  expect(effects).toBe(1);
  expect(requests).toBe(3);
});

test("incomplete streamed arguments never execute or enter the recovery request", async () => {
  let requests = 0;
  const f = await fixture({
    async *stream(input): AsyncIterable<ModelStreamEvent> {
      if (++requests === 1) {
        yield { type: "text_delta", text: "Reading next" };
        yield { type: "tool_call_start", toolCallId: "unfinished", name: "write" };
        yield { type: "tool_call_delta", toolCallId: "unfinished", name: "write", delta: '{"filePath":"unsafe', partialInput: { filePath: "NEVER_EXECUTE" } };
        throw transientFailure();
      }
      expect(JSON.stringify(input.messages)).not.toContain("NEVER_EXECUTE");
      expect(input.messages.flatMap((message) => message.parts).some((part) => part.type === "tool_call")).toBe(false);
      yield { type: "text_delta", text: "Recovered safely" };
      yield { type: "finish", reason: "stop" };
    },
  });
  expect((await f.service.submitPrompt({ sessionId: f.sessionId, text: "test" })).status).toBe("completed");
  expect(await f.store.events({ sessionId: f.sessionId, type: "tool.call_finished" })).toMatchObject([{ payload: { status: "failed", synthetic: true } }]);
});

test("partial stream retries exhaust the existing attempt budget", async () => {
  let requests = 0;
  const f = await fixture({ async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { type: "text_delta", text: `Partial ${++requests}` };
    throw transientFailure();
  } });
  expect((await f.service.submitPrompt({ sessionId: f.sessionId, text: "test" })).status).toBe("failed");
  expect(requests).toBe(2);
  expect(await f.store.events({ sessionId: f.sessionId, type: "turn.retry_scheduled" })).toHaveLength(1);
  expect((await parts(f.store, f.sessionId)).filter((part) => part.type === "text" && part.completion === "failed")).toHaveLength(2);
});

test("a finish with an open tool call retries before executing any calls in the batch", async () => {
  let requests = 0;
  let executed = 0;
  const f = await fixture({
    async *stream(input): AsyncIterable<ModelStreamEvent> {
      if (++requests === 1) {
        yield { type: "tool_call", name: "lookup", input: {} };
        yield { type: "tool_call_start", toolCallId: "open_call", name: "lookup" };
        yield { type: "finish", reason: "tool_use" };
      } else {
        const history = input.messages.flatMap((message) => message.parts);
        expect(history.filter((part) => part.type === "tool_call")).toHaveLength(1);
        expect(history.filter((part) => part.type === "tool_result")).toMatchObject([
          { synthetic: true, error: expect.stringContaining("before tool_call_end") },
        ]);
        yield { type: "text_delta", text: "Recovered after an incomplete tool stream." };
        yield { type: "finish", reason: "stop" };
      }
    },
  });
  f.registry.register({
    name: "lookup", description: "Look up an item", risk: "read", inputSchema: { type: "object" }, resources: () => false,
    execute: async () => { executed++; return { title: "lookup", output: "done" }; },
  });

  expect((await f.service.submitPrompt({ sessionId: f.sessionId, text: "Check availability" })).status).toBe("completed");
  expect(requests).toBe(2);
  expect(executed).toBe(0);
  expect(await f.store.events({ sessionId: f.sessionId, type: "turn.retry_scheduled" })).toHaveLength(1);
});

test("cancelling a scheduled partial-stream retry stops before another provider request", async () => {
  const controller = new AbortController();
  let requests = 0;
  const f = await fixture({ async *stream(): AsyncIterable<ModelStreamEvent> {
    requests++;
    yield { type: "text_delta", text: "partial" };
    throw transientFailure();
  } });
  const append = f.store.append.bind(f.store);
  f.store.append = async (event, options) => {
    await append(event, options);
    if (event.type === "turn.retry_scheduled") controller.abort();
  };
  expect((await f.runtime.runTurn({ sessionId: f.sessionId, cwd: f.cwd, signal: controller.signal })).status).toBe("cancelled");
  expect(requests).toBe(1);
});

test("consumer persistence failures are not retried as provider connection failures", async () => {
  let requests = 0;
  const f = await fixture({ async *stream(): AsyncIterable<ModelStreamEvent> {
    requests++;
    yield { type: "text_delta", text: "partial" };
    yield { type: "finish", reason: "stop" };
  } });
  const append = f.store.append.bind(f.store);
  let failedOnce = false;
  f.store.append = async (event, options) => {
    if (event.type === "message.part_committed" && !failedOnce) {
      failedOnce = true;
      throw new Error("network storage unavailable");
    }
    await append(event, options);
  };
  expect((await f.runtime.runTurn({ sessionId: f.sessionId, cwd: f.cwd })).status).toBe("failed");
  expect(requests).toBe(1);
  expect(await f.store.events({ sessionId: f.sessionId, type: "turn.retry_scheduled" })).toHaveLength(0);
});

test("a partial-stream recovery cannot bypass the context budget", async () => {
  let taskRequests = 0;
  const f = await fixture({
    resolveRequestLimits: () => ({ contextWindowTokens: 3_000, requestMaxOutputTokens: 100 }),
    async *stream(input): AsyncIterable<ModelStreamEvent> {
      if (input.purpose !== "task") throw new Error("summary unavailable");
      taskRequests++;
      yield { type: "text_delta", text: "界".repeat(5_000) };
      throw transientFailure();
    },
  }, { contextBudget: { framingSafetyTokens: 0 } });
  const result = await f.service.submitPrompt({ sessionId: f.sessionId, text: "test" });
  expect(result.status).toBe("failed");
  expect(taskRequests).toBe(1);
  expect(await f.store.events({ sessionId: f.sessionId, type: "model.request_prepared" })).toHaveLength(1);
});

test("request identity persistence failures inside provider.next are never retried", async () => {
  let requests = 0;
  const f = await fixture({ async *stream(input): AsyncIterable<ModelStreamEvent> {
    requests++;
    await input.onRequestIdentity?.({ provider: "test", model: "test" });
    yield { type: "text_delta", text: "unexpected" };
    yield { type: "finish", reason: "stop" };
  } });
  const append = f.store.append.bind(f.store);
  f.store.append = async (event, options) => {
    if (event.type === "model.request_identity") throw transientFailure();
    await append(event, options);
  };
  expect((await f.runtime.runTurn({ sessionId: f.sessionId, cwd: f.cwd })).status).toBe("failed");
  expect(requests).toBe(1);
  expect(await f.store.events({ sessionId: f.sessionId, type: "turn.retry_scheduled" })).toHaveLength(0);
});

test("partial-stream recovery can compact durable history before continuing", async () => {
  let taskRequests = 0;
  let summaryRequests = 0;
  const f = await fixture({ async *stream(input): AsyncIterable<ModelStreamEvent> {
    if (input.purpose !== "task") {
      summaryRequests++;
      yield { type: "text_delta", text: "<context_summary>Saved the interrupted progress; finish the user's task.</context_summary>" };
      yield { type: "finish", reason: "stop" };
    } else if (++taskRequests === 1) {
      yield { type: "text_delta", text: "x".repeat(800) };
      throw transientFailure();
    } else {
      expect(text(input)).toContain("Saved the interrupted progress");
      yield { type: "text_delta", text: "done" };
      yield { type: "finish", reason: "stop" };
    }
  } }, { contextBudget: { maxInputChars: 1_000, preserveRecentMessages: 0 } });
  expect(await f.service.submitPrompt({ sessionId: f.sessionId, text: "u".repeat(200) })).toMatchObject({ status: "completed" });
  expect(taskRequests).toBe(2);
  expect(summaryRequests).toBe(2);
  expect(await f.store.events({ sessionId: f.sessionId, type: "turn.compaction_completed" })).toHaveLength(1);
});

test("a truncated Responses SSE stream recovers through the real provider adapter", async () => {
  let requests = 0;
  const provider = new CodexApiResponsesModel({
    model: "gpt-6.2-sol", apiKey: "test-key", baseUrl: "https://gateway.test/v1", env: {},
    backpressureCoordinator: new ProviderBackpressureCoordinator(),
    fetch: (async (_url, init) => {
      requests++;
      if (requests === 2) expect(String(init?.body)).toContain("Interrupted SSE text");
      const content = requests === 1 ? "Interrupted SSE text" : "Completed SSE text";
      const events: unknown[] = [
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: `message_${requests}`, phase: "final_answer" } },
        { type: "response.output_text.delta", output_index: 0, delta: content },
      ];
      if (requests === 2) events.push({ type: "response.completed", response: { status: "completed" } });
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch,
  });
  const f = await fixture({ async *stream(input): AsyncIterable<ModelStreamEvent> {
    yield* provider.stream({
      messages: input.messages, system: input.system,
      ...(input.developer ? { developer: input.developer } : {}),
      ...(input.contextualUser ? { contextualUser: input.contextualUser } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.onRequestIdentity ? { onRequestIdentity: input.onRequestIdentity } : {}),
    });
  } });
  expect((await f.service.submitPrompt({ sessionId: f.sessionId, text: "test" })).status).toBe("completed");
  expect(requests).toBe(2);
  expect((await parts(f.store, f.sessionId)).filter((part) => part.type === "text" && part.completion === "failed")).toMatchObject([{ text: "Interrupted SSE text" }]);
});
