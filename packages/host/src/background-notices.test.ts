import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelStreamInput } from "@chili/core";
import { processNoticeSource, type RuntimeEvent } from "@chili/protocol";
import { createChiliHost } from "./host.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "chili-notices-"));
  const finish = latch();
  const foreground = latch();
  const pending = latch();
  const settled = latch();
  const events: RuntimeEvent[] = [];
  const requests: ModelStreamInput[] = [];
  const batches: Array<Array<{ name: string; input: Record<string, unknown> }>> = [];
  let backgroundSignal: AbortSignal | undefined;
  const options = { cwd, chiliHome: join(cwd, "home"), model: "fake", mcpConnectMode: "manual" as const,
    permissionProfile: "full-access" as const, staleTurnRecoveryIntervalMs: false as const };
  const host = await createChiliHost({
    ...options,
    modelRouter: { async *stream(input) {
      requests.push(input);
      const calls = batches.shift();
      if (calls?.length) {
        for (const call of calls) yield { type: "tool_call", ...call };
        yield { type: "finish", reason: "tool_use" };
      } else {
        yield { type: "text_delta", text: "Done." };
        yield { type: "finish", reason: "stop" };
      }
    } },
    bashRunner: { async run(request) {
      if (request.command === "background job") {
        backgroundSignal = request.signal;
        request.signal.addEventListener("abort", finish.resolve, { once: true });
        await request.onRawOutput?.({ stream: "stdout", chunk: Buffer.from("launch output\n") });
        await finish.promise;
        request.signal.throwIfAborted();
        await request.onRawOutput?.({ stream: "stdout", chunk: Buffer.from("finished output\n") });
      } else if (request.command === "finish during batch") {
        finish.resolve();
        await foreground.promise;
      }
      return { exitCode: 0, signal: null, stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0,
        stdoutTruncated: false, stderrTruncated: false, durationMs: 1, outputLimitBytes: request.maxOutputBytes, timedOut: false, aborted: false };
    } },
  });
  const sessionId = (await host.service.createSession()).sessionId;
  host.events.subscribe((event) => {
    events.push(event);
    if (event.type === "process.settled") settled.resolve();
    if (event.type === "session.input_queue_changed" && event.payload.items.some((item) => item.notice && item.state === "pending")) pending.resolve();
  });
  cleanups.push(async () => {
    foreground.resolve();
    await host.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const prompt = (text: string) => host.service.submitPrompt({ sessionId, text });
  batches.push([{ name: "bash", input: { command: "background job", background: true } }]);
  expect((await prompt("Launch the job.")).status).toBe("completed");
  const started = events.find((event) => event.type === "process.started")!;
  const processId = started.payload.processId;
  const receipt = () => host.service.getInput(sessionId, processNoticeSource(processId));
  return { host, sessionId, processId, events, requests, batches, prompt, receipt, signal: backgroundSignal!,
    finish, foreground, pending, settled, options };
}

test("idle process completion runs once and survives history and snapshot reconstruction", async () => {
  const f = await fixture();
  expect(f.host.events.processSnapshot!(f.sessionId).payload.processes).toMatchObject([{ processId: f.processId }]);
  f.finish.resolve();
  await f.pending.promise;
  await f.host.service.waitForIdle();
  expect(f.requests).toHaveLength(3);
  expect(f.receipt()).toMatchObject({ mode: "followup", state: "settled", outcome: "completed", readAt: expect.any(Number),
    notice: { kind: "process", processId: f.processId, status: "exited" } });
  const text = f.receipt()!.text;
  expect(text).toMatch(/exited with code 0 after \d+ ms\.\nUnread output:\nfinished output\n$/u);
  expect(f.events.find((event) => event.type === "process.settled")?.payload).toMatchObject({ processId: f.processId, status: "exited", exitCode: 0 });
  expect(f.host.events.processSnapshot!(f.sessionId).payload.processes).toMatchObject([{ processId: f.processId, status: "exited" }]);
  await f.host.close();
  const restarted = await createChiliHost(f.options);
  try {
    const snapshot = await restarted.events.runtimeSnapshot!({ sessionId: f.sessionId });
    expect(snapshot.events.find((event) => event.type === "process.snapshot")?.payload).toEqual({ processes: [] });
    expect(snapshot.events.some((event) => event.type === "message.created" && event.payload.notice?.kind === "process")).toBe(true);
    expect((await restarted.store.events({ sessionId: f.sessionId })).some((event) => event.type.startsWith("process."))).toBe(false);
    expect((await restarted.store.conversationPage({ sessionId: f.sessionId })).messages.filter((message) => message.notice)).toHaveLength(1);
  } finally { await restarted.close(); }
});

test("busy process completion waits for the whole tool batch before joining its owner's input", async () => {
  const f = await fixture();
  f.batches.push(["finish during batch", "second command"].map((command) => ({ name: "bash", input: { command } })));
  const work = f.prompt("Run both commands.");
  await f.pending.promise;
  expect(f.receipt()).toMatchObject({ state: "pending" });
  expect(f.receipt()?.messageId).toBeUndefined();
  f.foreground.resolve();
  expect((await work).status).toBe("completed");
  expect(f.receipt()?.parentInputId).toBeString();
  const delivery = f.events.findIndex((event) => event.type === "message.created" && !!event.payload.notice);
  expect(delivery).toBeGreaterThan(f.events.findLastIndex((event) => event.type === "tool.call_finished"));
  expect(f.requests.at(-1)?.messages.at(-1)?.parts[0]).toMatchObject({ type: "text", text: f.receipt()!.text });
});

test("terminal process read with waitMs withdraws a pending notice", async () => {
  const f = await fixture();
  f.batches.push([{ name: "process", input: { action: "read", processId: f.processId, waitMs: 5000 } }]);
  f.host.events.subscribe((event) => {
    if (event.type === "tool.call_started" && event.payload.toolName === "process") f.finish.resolve();
  });
  expect((await f.prompt("Synchronize explicitly.")).status).toBe("completed");
  expect(f.receipt()).toMatchObject({ state: "settled", outcome: "cancelled" });
  expect(f.receipt()?.readAt).toBeUndefined();
  expect(f.events.some((event) => event.type === "message.created" && !!event.payload.notice)).toBe(false);
});

test("user Stop preserves a process and its pending completion waits for the next user run", async () => {
  const f = await fixture();
  await f.host.service.interrupt(f.sessionId);
  expect(f.signal.aborted).toBe(false);
  f.finish.resolve();
  await f.pending.promise;
  expect(f.host.service.inputQueue(f.sessionId)).toMatchObject({ paused: true, pendingCount: 1 });
  expect(f.host.service.isRunning(f.sessionId)).toBe(false);
  expect((await f.prompt("Continue.")).status).toBe("completed");
  expect(f.receipt()?.parentInputId).toBeString();
});

test.each(["tool", "client", "session", "archive", "delete", "runtime shutdown", "close"])("%s stop terminates a process without a completion notice", async (stop) => {
  const f = await fixture();
  if (stop === "tool") {
    f.batches.push([{ name: "process", input: { action: "stop", processId: f.processId } }]);
    await f.prompt("Stop the job.");
  } else if (stop === "client") expect(await f.host.service.stopProcess(f.sessionId, f.processId)).toBe(true);
  else if (stop === "session") expect(await f.host.service.stopSessionProcesses(f.sessionId)).toBe(true);
  else if (stop === "archive") await f.host.service.archiveSession(f.sessionId);
  else if (stop === "delete") await f.host.service.deleteSession(f.sessionId);
  else if (stop === "runtime shutdown") await f.host.service.shutdown();
  else await f.host.close();
  await f.settled.promise;
  expect(f.events.find((event) => event.type === "process.settled")?.payload).toMatchObject({ processId: f.processId, status: "stopped" });
  expect(f.events.some((event) => event.type === "session.input_queue_changed" && event.payload.items.some((item) => item.notice))).toBe(false);
});
