import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ModelRouter, ModelStreamInput } from "@chili/core";
import type { ChiliEvent, SessionId, ToolCallId } from "@chili/protocol";
import type { BashRunner } from "@chili/tools";
import { createChiliHost, type ChiliHost, type ChiliHostOptions } from "./host.js";
import { fakeSandboxBackend } from "./permission-testing.js";

/** Design §6.2 / acceptance A4: a model denial corrected by the user, once. */

const escalated = (command: string, justification = "Fixture needs one loopback port") => ({
  command, sandbox_permissions: "require_escalated", justification,
  permission_targets: { network: [{ kind: "loopback", protocol: "tcp", port: 9, operation: "connect" }] },
});

type Step = { tool: Record<string, unknown>; name?: string; before?: Promise<void> } | { text: string };

interface Fixture {
  host: ChiliHost;
  sessionId: SessionId;
  executed: string[];
  reviews: ModelStreamInput[];
  taskInputs: ModelStreamInput[];
  events: ChiliEvent[];
  finished(): Array<Extract<ChiliEvent, { type: "tool.call_finished" }>>;
}

async function withFixture(steps: Step[], options: {
  review?: (input: ModelStreamInput) => "allow" | "deny";
  modules?: ChiliHostOptions["modules"];
}, run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "chili-correction-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  const executed: string[] = [];
  const reviews: ModelStreamInput[] = [];
  const taskInputs: ModelStreamInput[] = [];
  const events: ChiliEvent[] = [];
  const script = [...steps];
  const model: ModelRouter = { async *stream(input) {
    taskInputs.push(input);
    const step = script.shift() ?? { text: "done" };
    if ("text" in step) {
      yield { type: "text_delta", text: step.text };
      yield { type: "finish", reason: "stop" };
      return;
    }
    await step.before;
    yield { type: "tool_call", name: step.name ?? "bash", input: step.tool };
    yield { type: "finish", reason: "tool_use" };
  } };
  const bashRunner: BashRunner = { async run(request) {
    executed.push(request.command);
    return { exitCode: 0, signal: null, stdout: "ok", stderr: "", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 2,
      stderrBytes: 0, outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false, sandbox: "none" };
  } };
  const host = await createChiliHost({ cwd, chiliHome: join(root, "home"), model: "fake", modelRouter: model,
    permissionProfile: "auto-review", mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false,
    sandboxBackend: fakeSandboxBackend(), bashRunner, onEvent: (event) => { events.push(event); },
    ...(options.modules ? { modules: options.modules } : {}),
    reviewerModelRouter: { async *stream(input) {
      reviews.push(input);
      yield { type: "text_delta", text: JSON.stringify({ decision: options.review?.(input) ?? "deny", reason: "Not part of the task." }) };
      yield { type: "finish", reason: "stop" };
    } } });
  try {
    const { sessionId } = await host.service.createSession();
    const finished = () => events.filter((event): event is Extract<ChiliEvent, { type: "tool.call_finished" }> => event.type === "tool.call_finished");
    await run({ host, sessionId, executed, reviews, taskInputs, events, finished });
  } finally {
    try { await host.close(); } finally { await rm(root, { recursive: true, force: true }); }
  }
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!ready() && Date.now() < deadline) await Bun.sleep(5);
  expect(ready()).toBe(true);
}

function reviewOf(events: ChiliEvent[], callId: ToolCallId): Record<string, unknown> {
  return Object.assign({}, ...events.filter((event) => event.type === "tool.call_updated" && event.payload.callId === callId
    && event.payload.metadata?.review && !event.payload.metadata.reviewObservation).map((event) =>
    event.type === "tool.call_updated" ? event.payload.metadata!.review : {}));
}

test("a corrected model denial runs nothing on click and the identical call once, without model review", async () => {
  const resend = deferred();
  const command = "curl -s http://127.0.0.1:9/";
  await withFixture([
    { tool: escalated(command) }, { text: "The reviewer denied it." },
    // After the user's correction: the identical call twice.
    { tool: escalated(command), before: resend.promise }, { tool: escalated(command) }, { text: "done" },
  ], {}, async ({ host, sessionId, executed, reviews, taskInputs, events, finished }) => {
    expect((await host.service.submitPrompt({ sessionId, text: "Check the local service." })).status).toBe("completed");
    const denied = finished()[0]!;
    expect(denied.payload.status).toBe("failed");
    expect(denied.payload.reviewDenialSource).toBe("model");
    expect(reviewOf(events, denied.payload.callId)).toMatchObject({ decision: "deny", source: "model" });
    expect(reviews).toHaveLength(1);
    // The source survives a reload: the compacted snapshot rebuilds it from the store.
    const snapshot = await host.events.runtimeSnapshot!({ sessionId });
    expect(JSON.stringify(snapshot)).toContain('"reviewDenialSource":"model"');

    const corrected = await host.correctDeniedCall({ rootSessionId: sessionId, callId: denied.payload.callId, idempotencyKey: "click-1" });
    expect(corrected).toEqual({ status: "corrected", callId: denied.payload.callId, actorSessionId: sessionId });
    // The click itself executes nothing; a repeated click is idempotent.
    expect(executed).toEqual([]);
    expect(await host.correctDeniedCall({ rootSessionId: sessionId, callId: denied.payload.callId }))
      .toMatchObject({ status: "replayed" });

    resend.resolve();
    await waitFor(() => finished().length === 3);
    const [, once, again] = finished();
    // The identical call with a new callId: no model review, source user, executed once.
    expect(once!.payload.callId).not.toBe(denied.payload.callId);
    expect(once!.payload.status).toBe("completed");
    expect(reviewOf(events, once!.payload.callId)).toMatchObject({ decision: "allow", source: "user" });
    // The fingerprint is single-use: the next identical call is reviewed (and denied) again.
    expect(again!.payload.status).toBe("failed");
    expect(reviewOf(events, again!.payload.callId)).toMatchObject({ decision: "deny", source: "model" });
    expect(executed).toEqual([command]);
    expect(reviews).toHaveLength(2);

    // The note reached the actor's context as the user's input.
    const noteTurn = taskInputs.find((input) => JSON.stringify(input.messages).includes("approved that exact action once"));
    expect(noteTurn).toBeDefined();
    expect(await host.correctDeniedCall({ rootSessionId: sessionId, callId: denied.payload.callId })).toMatchObject({ status: "used" });
    // A retried click with the original key still gets its original outcome.
    expect(await host.correctDeniedCall({ rootSessionId: sessionId, callId: denied.payload.callId, idempotencyKey: "click-1" }))
      .toMatchObject({ status: "replayed" });
  });
});

test("one changed argument does not match the correction", async () => {
  const resend = deferred();
  const command = "curl -s http://127.0.0.1:9/";
  await withFixture([
    { tool: escalated(command) }, { text: "denied" },
    { tool: escalated(`${command}?x=1`), before: resend.promise },
    { tool: escalated(command, "A different justification") },
    { tool: escalated(command) }, { text: "done" },
  ], {}, async ({ host, sessionId, executed, reviews, events, finished }) => {
    await host.service.submitPrompt({ sessionId, text: "Check the local service." });
    const denied = finished()[0]!;
    expect((await host.correctDeniedCall({ rootSessionId: sessionId, callId: denied.payload.callId })).status).toBe("corrected");
    resend.resolve();
    await waitFor(() => finished().length === 4);
    const [, changedCommand, changedJustification, identical] = finished();
    for (const call of [changedCommand!, changedJustification!]) {
      expect(call.payload.status).toBe("failed");
      expect(reviewOf(events, call.payload.callId)).toMatchObject({ decision: "deny", source: "model" });
    }
    // The unused correction still matches the identical call afterwards.
    expect(identical!.payload.status).toBe("completed");
    expect(reviewOf(events, identical!.payload.callId)).toMatchObject({ source: "user" });
    expect(executed).toEqual([command]);
    expect(reviews).toHaveLength(3);
  });
});

test("extension vetoes still apply and only model denials are correctable", async () => {
  const resend = deferred();
  const command = "curl -s http://127.0.0.1:9/";
  let veto = false;
  await withFixture([
    { tool: escalated(command) }, { text: "denied" },
    { tool: escalated(command), before: resend.promise },
    { tool: { command: "rm -rf ~" } }, { text: "done" },
  ], { modules: [{ id: "fixture.veto", tools: { review: async () => veto
    ? { decision: "deny", reason: "Extension policy forbids this." } : { decision: "allow" } } }] },
  async ({ host, sessionId, executed, events, finished }) => {
    await host.service.submitPrompt({ sessionId, text: "Check the local service." });
    const denied = finished()[0]!;
    expect((await host.correctDeniedCall({ rootSessionId: sessionId, callId: denied.payload.callId })).status).toBe("corrected");
    veto = true;
    resend.resolve();
    await waitFor(() => finished().length === 3);
    const [, vetoed, hardDenied] = finished();
    expect(vetoed!.payload.status).toBe("failed");
    expect(JSON.stringify(reviewOf(events, vetoed!.payload.callId))).toContain("Extension policy forbids this.");
    expect(hardDenied!.payload.status).toBe("failed");
    expect([vetoed!.payload.reviewDenialSource, hardDenied!.payload.reviewDenialSource]).toEqual(["extension", "hard_deny"]);
    expect(executed).toEqual([]);
    // Neither an extension veto nor a hard denial offers the correction.
    for (const call of [vetoed!, hardDenied!]) {
      expect(await host.correctDeniedCall({ rootSessionId: sessionId, callId: call.payload.callId })).toMatchObject({ status: "not_found" });
    }
    // The consumed correction stays used; an unknown root cannot correct the call either.
    expect(await host.correctDeniedCall({ rootSessionId: sessionId, callId: denied.payload.callId })).toMatchObject({ status: "used" });
    expect(await host.correctDeniedCall({ rootSessionId: "session_other" as SessionId, callId: denied.payload.callId }))
      .toMatchObject({ status: "not_found" });
  });
});

test("a model denial stays correctable after a Host restart, and the identical resend runs once", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-correction-restart-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  const command = "curl -s http://127.0.0.1:9/";
  const executed: string[] = [];
  const reviews: number[] = [];
  const open = (script: Step[]) => createChiliHost({ cwd, chiliHome: join(root, "home"), model: "fake", permissionProfile: "auto-review",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, sandboxBackend: fakeSandboxBackend(),
    modelRouter: { async *stream() {
      const step = script.shift() ?? { text: "done" };
      if ("text" in step) { yield { type: "text_delta", text: step.text }; yield { type: "finish", reason: "stop" }; return; }
      yield { type: "tool_call", name: "bash", input: step.tool };
      yield { type: "finish", reason: "tool_use" };
    } },
    bashRunner: { async run(request) {
      executed.push(request.command);
      return { exitCode: 0, signal: null, stdout: "ok", stderr: "", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 2,
        stderrBytes: 0, outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false, sandbox: "none" };
    } },
    reviewerModelRouter: { async *stream() {
      reviews.push(1);
      yield { type: "text_delta", text: JSON.stringify({ decision: "deny", reason: "Not part of the task." }) };
      yield { type: "finish", reason: "stop" };
    } } });
  try {
    const first = await open([{ tool: escalated(command) }, { text: "denied" }]);
    const { sessionId } = await first.service.createSession();
    await first.service.submitPrompt({ sessionId, text: "Check the local service." });
    const deniedCall = (await first.store.events({ sessionId, type: "tool.call_finished" }))[0]!;
    await first.close();

    const events: ChiliEvent[] = [];
    const second = await open([{ tool: escalated(command) }, { text: "done" }]);
    const unsubscribe = second.events.subscribe((event) => { events.push(event); });
    try {
      const callId = (deniedCall.payload as { callId: ToolCallId }).callId;
      expect(second.correctableDenials(sessionId).map((denial) => denial.callId)).toEqual([callId]);
      expect((await second.correctDeniedCall({ rootSessionId: sessionId, callId })).status).toBe("corrected");
      await waitFor(() => executed.length === 1 && events.some((event) => event.type === "approval.correction_closed"));
      expect(events.find((event) => event.type === "approval.correction_recorded")).toMatchObject({ payload: { deniedCallId: callId } });
      expect(events.find((event) => event.type === "approval.correction_closed")).toMatchObject({ payload: { reason: "consumed" } });
      expect(executed).toEqual([command]);
      expect(reviews).toHaveLength(1);
    } finally { unsubscribe(); await second.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a sub-agent's corrected denial reaches the sub-agent, and its identical resend runs once", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-correction-child-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  const command = "curl -s http://127.0.0.1:9/";
  const executed: Array<{ command: string; sessionId?: string }> = [];
  const childInputs: ModelStreamInput[] = [];
  let rootSession: SessionId | undefined;
  let rootCalls = 0;
  let childCalls = 0;
  const text = (input: ModelStreamInput) => JSON.stringify(input.messages);
  const host = await createChiliHost({ cwd, chiliHome: join(root, "home"), model: "fake", permissionProfile: "auto-review",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, sandboxBackend: fakeSandboxBackend(),
    modelRouter: { async *stream(input) {
      if (input.sessionId === rootSession) {
        if (rootCalls++ === 0) {
          yield { type: "tool_call", name: "agent_spawn", input: { name: "worker", prompt: "Check the local service." } };
          yield { type: "finish", reason: "tool_use" };
        } else { yield { type: "text_delta", text: "delegated" }; yield { type: "finish", reason: "stop" }; }
        return;
      }
      childInputs.push(input);
      childCalls++;
      // First input: the denied call. After the trusted note: the identical call once, then done.
      const sawNote = text(input).includes("approved that exact action once");
      const alreadyRetried = sawNote && text(input).split("approved that exact action once")[1]!.includes("tool_result");
      if ((childCalls === 1) || (sawNote && !alreadyRetried)) {
        yield { type: "tool_call", name: "bash", input: escalated(command) };
        yield { type: "finish", reason: "tool_use" };
      } else { yield { type: "text_delta", text: "worker done" }; yield { type: "finish", reason: "stop" }; }
    } },
    bashRunner: { async run(request) {
      executed.push({ command: request.command, ...(request.sessionId ? { sessionId: request.sessionId } : {}) });
      return { exitCode: 0, signal: null, stdout: "ok", stderr: "", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 2,
        stderrBytes: 0, outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false, sandbox: "none" };
    } },
    reviewerModelRouter: { async *stream() {
      yield { type: "text_delta", text: JSON.stringify({ decision: "deny", reason: "Not part of the task." }) };
      yield { type: "finish", reason: "stop" };
    } } });
  try {
    const { sessionId } = await host.service.createSession();
    rootSession = sessionId;
    await host.service.submitPrompt({ sessionId, text: "Delegate the check." });
    await host.waitForAgents();
    const denial = host.correctableDenials(sessionId);
    expect(denial).toHaveLength(1);
    expect(denial[0]!.actorSessionId).not.toBe(sessionId);
    expect(executed).toEqual([]);
    const corrected = await host.correctDeniedCall({ rootSessionId: sessionId, callId: denial[0]!.callId });
    expect(corrected).toMatchObject({ status: "corrected", actorSessionId: denial[0]!.actorSessionId });
    await waitFor(() => executed.length === 1);
    await host.waitForAgents();
    // The trusted note reached the sub-agent's own context, and the sub-agent ran its identical call once.
    expect(childInputs.some((input) => input.sessionId === denial[0]!.actorSessionId && text(input).includes("approved that exact action once"))).toBe(true);
    expect(executed).toEqual([{ command, sessionId: denial[0]!.actorSessionId }]);
    expect((await host.store.events({ sessionId, type: "approval.correction_closed" }))).toMatchObject([{ payload: { reason: "consumed" } }]);
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});
