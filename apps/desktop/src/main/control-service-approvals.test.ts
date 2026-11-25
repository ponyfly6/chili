import { expect, test } from "bun:test";
import { RuntimeHttpError, type AttachApprovalClientRequest, type RuntimeClient } from "@chili/sdk";
import { acceptedInput, emptyInputQueue } from "./testing/input-receipts.js";
import { DesktopControlService } from "./control-service.js";
import { parseDesktopRequest, parseDesktopResponse } from "../shared/contracts.js";

const card = {
  rootSessionId: "root", rootTurnId: "turn_1", actorSessionId: "child", actorLabel: "reviewer · /root/reviewer",
  toolName: "bash", action: "printf ok > /outside/file", cwd: "/repo", background: false,
  grants: [{ kind: "write", label: "允许写入文件 /outside/file" }],
  options: ["allow_once", "allow_session", "deny", "deny_with_feedback"], planDigest: "plan_1",
};

function presenceClient(order: string[]) {
  const live = new Set<string>();
  return {
    live,
    attachApprovalClient: async (input: AttachApprovalClientRequest) => {
      order.push(`attach:${input.rootSessionId}:${input.kind}`);
      live.add(input.rootSessionId);
      input.onAttached?.();
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      live.delete(input.rootSessionId);
    },
  };
}

test("the desktop attaches as the approval client of a root before its first prompt is admitted", async () => {
  const order: string[] = [];
  const presence = presenceClient(order);
  const client = {
    ...presence,
    submitPromptAsync: async (input: { sessionId: string; text: string; submissionId: string }) => {
      order.push(`submit:${input.sessionId}`);
      return acceptedInput(input.sessionId, input.text, true, input.submissionId);
    },
    listSessions: async () => [{ id: "root", cwd: "/repo", status: "active", createdAt: 1, updatedAt: 1 }],
    archiveSession: async () => { order.push("archive"); },
    sessionEvents: async () => [],
  } as unknown as RuntimeClient;
  const service = serviceFor(client);
  await service.invoke({ type: "session.send", sessionId: "root", text: "write outside", mode: "followup", submissionId: "s1" });
  await service.invoke({ type: "session.send", sessionId: "root", text: "again", mode: "followup", submissionId: "s2" });
  expect(order).toEqual(["attach:root:desktop", "submit:root", "submit:root"]);
  expect(presence.live.has("root")).toBe(true);

  // Archived conversations have nobody answering their cards.
  await service.invoke({ type: "session.archive", sessionId: "root" });
  await waitUntil(() => !presence.live.has("root"));
  await service.close();
});

test("resuming paused work attaches first, and shutdown detaches every root", async () => {
  const order: string[] = [];
  const presence = presenceClient(order);
  const client = {
    ...presence,
    listSessions: async () => [{ id: "root", cwd: "/repo", status: "active", createdAt: 1, updatedAt: 1 }],
    openSession: async () => { order.push("open"); },
    resumeInputs: async ({ sessionId }: { sessionId: string }) => { order.push("resume"); return emptyInputQueue(sessionId); },
    conversationPage: async () => ({ sessionId: "root", messages: [] }),
    eventSnapshot: async () => ({ events: [] }),
    listAgents: async () => [],
    listPendingApprovals: async () => [],
    pendingUserInputs: async () => [],
  } as unknown as RuntimeClient;
  const service = serviceFor(client);
  await service.invoke({ type: "session.resume", sessionId: "root" });
  expect(order.slice(0, 3)).toEqual(["open", "attach:root:desktop", "resume"]);
  service.beginShutdown();
  await waitUntil(() => presence.live.size === 0);
});

test("card decisions map to resolved, conflict and closed outcomes without retrying the write", async () => {
  const decisions: unknown[] = [];
  let next: () => Promise<unknown> = async () => ({ approvalId: "a1", status: "resolved", decision: "allow_once", revision: 2 });
  const client = {
    resolveApproval: async (input: unknown) => { decisions.push(input); return next(); },
  } as unknown as RuntimeClient;
  const service = serviceFor(client);
  const request = parseDesktopRequest({ type: "approval.resolve", rootSessionId: "root", approvalId: "a1", revision: 1, action: "allow_once", idempotencyKey: "desktop_a1_1_allow_once" });
  expect(await service.invoke(request)).toEqual({ status: "resolved", decision: "allow_once" });
  next = async () => { throw new RuntimeHttpError(409, "Approval is no longer pending."); };
  expect(await service.invoke(request)).toEqual({ status: "conflict", message: "该审批已被处理或已关闭" });
  next = async () => { throw new RuntimeHttpError(404, "missing"); };
  expect(await service.invoke(request)).toEqual({ status: "not_found", message: "该审批已关闭" });
  next = async () => { throw new RuntimeHttpError(400, "body.action is not offered by this approval"); };
  await expect(service.invoke(request)).rejects.toThrow("not offered");
  expect(decisions).toHaveLength(4);
  expect(decisions[0]).toMatchObject({ rootSessionId: "root", approvalId: "a1", revision: 1, action: "allow_once", idempotencyKey: "desktop_a1_1_allow_once" });

  const feedback = parseDesktopRequest({ type: "approval.resolve", rootSessionId: "root", approvalId: "a1", revision: 1, action: "deny_with_feedback", feedback: "  改成只写工作区  ", idempotencyKey: "k2" });
  next = async () => ({ approvalId: "a1", status: "resolved", decision: "deny_with_feedback", revision: 2 });
  await service.invoke(feedback);
  expect(decisions[4]).toMatchObject({ action: "deny_with_feedback", feedback: "改成只写工作区" });
  expect(() => parseDesktopRequest({ type: "approval.resolve", rootSessionId: "root", approvalId: "a1", revision: 1, action: "deny_with_feedback", feedback: "  ", idempotencyKey: "k3" }))
    .toThrow("Explain");
  expect(() => parseDesktopResponse(request, { status: "resolved", decision: "allow_once", extra: 1 })).toThrow();
});

test("correction and process controls follow what the runtime offers", async () => {
  const calls: unknown[] = [];
  const base = {
    stopProcess: async (input: unknown) => { calls.push(input); return { stopped: true }; },
  };
  const without = serviceFor(base as unknown as RuntimeClient);
  expect(await without.invoke({ type: "runtime.features" })).toEqual({ correctDeniedCall: false });
  await expect(without.invoke({ type: "tool-call.correct", rootSessionId: "root", callId: "call_1", idempotencyKey: "k" })).rejects.toThrow("不支持");
  expect(await without.invoke({ type: "process.stop", sessionId: "root", processId: "proc_1" })).toEqual({ stopped: true });
  expect(calls[0]).toMatchObject({ sessionId: "root", processId: "proc_1" });

  const corrections: unknown[] = [];
  const withCorrection = serviceFor({ ...base, correctDeniedCall: async (input: unknown) => { corrections.push(input); return {}; } } as unknown as RuntimeClient);
  expect(await withCorrection.invoke({ type: "runtime.features" })).toEqual({ correctDeniedCall: true });
  expect(await withCorrection.invoke({ type: "tool-call.correct", rootSessionId: "root", callId: "call_1", idempotencyKey: "k" })).toEqual({ status: "recorded" });
  expect(corrections[0]).toMatchObject({ rootSessionId: "root", callId: "call_1", idempotencyKey: "k" });
});

test("a root snapshot keeps the decidable cards of its sub-agents", async () => {
  const pending = [
    { id: "a_child", sessionId: "child", permission: "bash", patterns: [], createdAt: 2, revision: 1, rootSessionId: "root", actorSessionId: "child", card },
    { id: "a_routed", sessionId: "grandchild_unknown", permission: "bash", patterns: [], createdAt: 3, revision: 1, rootSessionId: "root", actorSessionId: "grandchild_unknown", card: { ...card, actorSessionId: "grandchild_unknown" } },
    { id: "a_other", sessionId: "other", permission: "bash", patterns: [], createdAt: 4, revision: 1, rootSessionId: "other", actorSessionId: "other", card: { ...card, rootSessionId: "other", actorSessionId: "other" } },
  ];
  const client = {
    conversationPage: async () => ({ sessionId: "root", messages: [] }),
    eventSnapshot: async () => ({ events: [] }),
    listAgents: async () => [{ agentId: "child", parentAgentId: "root", name: "reviewer", path: "/root/reviewer", state: "running" }],
    listPendingApprovals: async () => pending,
    pendingUserInputs: async () => [],
  } as unknown as RuntimeClient;
  const request = { type: "session.snapshot" as const, sessionId: "root" };
  const snapshot = parseDesktopResponse(request, await serviceFor(client).invoke(request));
  expect(snapshot.pendingApprovals.map((row) => row.id)).toEqual(["a_child", "a_routed"]);
  expect(snapshot.pendingApprovals[0]?.card?.actorLabel).toBe("reviewer · /root/reviewer");
  expect(snapshot.pendingApprovals[0]?.revision).toBe(1);
});

function serviceFor(client: RuntimeClient): DesktopControlService {
  client.openSession ??= async () => undefined;
  client.inputQueue ??= async ({ sessionId }) => emptyInputQueue(sessionId);
  client.getInput ??= async () => undefined;
  client.resumeInputs ??= async ({ sessionId }) => emptyInputQueue(sessionId);
  const sidecar = {
    state: () => ({ sidecar: { phase: "healthy" as const, attempt: 0 }, queuedBySession: {} }),
    getClient: () => client,
    getClientContext: () => ({ client, generation: 1 }),
    currentGeneration: () => 1,
    currentWorkspace: () => "/repo",
    setQueuedCount: () => undefined,
  };
  return new DesktopControlService({
    sidecar: sidecar as never,
    selectWorkspace: async () => undefined,
    persistWorkspace: async () => undefined,
    emitQueue: () => undefined,
    onError: () => undefined,
  });
}

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}
