import { expect, test } from "bun:test";
import type { ChiliEvent, SessionId, ToolCallId, TurnId } from "@chili/protocol";
import { createBashTool, type BashRunner } from "../builtins/bash.js";
import { createCodeModeTool } from "../builtins/code-mode.js";
import { ToolDispatchScope } from "../dispatch-scope.js";
import { BuiltinToolCatalog, ToolExecutor } from "../executor.js";
import { InMemoryToolRegistry } from "../registry.js";
import { EMPTY_PERMISSION_TARGETS } from "../sandbox/contract.js";
import type { ChiliToolDefinition, ToolExecutionGate, ToolReviewRequest } from "../types.js";
import { ExecutionPermitIssuer } from "./permit.js";

const ids = { sessionId: "session_child" as SessionId, turnId: "turn_child" as TurnId, cwd: process.cwd() };

function setup(tools: ChiliToolDefinition[], gate: ToolExecutionGate) {
  const events: ChiliEvent[] = [];
  const permits = new ExecutionPermitIssuer();
  const registry = new InMemoryToolRegistry();
  const builtinTools = new BuiltinToolCatalog();
  for (const tool of tools) builtinTools.register(registry, tool);
  const executor = new ToolExecutor({
    registry, builtinTools, permits, gate, events: { publish: async (event) => { events.push(event); } },
    resolvePlanIdentity: async () => ({ rootSessionId: "session_root" as SessionId, rootTurnId: "turn_root" as TurnId,
      delegationChain: ["session_root" as SessionId, "session_child" as SessionId], actorLabel: "reader (/root/reader)" }),
  });
  return { executor, permits, events };
}

function allowWithPermit(permits: () => ExecutionPermitIssuer, seen: ToolReviewRequest[] = []): ToolExecutionGate {
  return { async review(request) {
    seen.push(request);
    return { decision: "allow", source: "policy", permit: permits().issue({ plan: request.plan!, profile: "request-approval", source: "policy", approved: EMPTY_PERMISSION_TARGETS }) };
  } };
}

const plain = (name: string, execute: ChiliToolDefinition["execute"], extra: Partial<ChiliToolDefinition> = {}): ChiliToolDefinition => ({
  name, description: name, risk: "read", codeMode: true, inputSchema: { type: "object" }, isConcurrencySafe: false, resources: () => false, execute, ...extra,
});

test("the executor builds one Host-identified plan per call and consumes its permit right before execution", async () => {
  const seen: ToolReviewRequest[] = [];
  let issuer!: ExecutionPermitIssuer;
  let consumedAtEntry: boolean | undefined;
  const tool = plain("probe", async (_input, context) => {
    consumedAtEntry = issuer.isConsumed(context.permit);
    expect(context.reviewSource).toBe("policy");
    return { title: "probe", output: "ran" };
  });
  const state = setup([tool], allowWithPermit(() => issuer, seen));
  issuer = state.permits;
  expect(await state.executor.execute({ ...ids, toolName: "probe", input: {} })).toMatchObject({ status: "completed" });
  expect(consumedAtEntry).toBe(true);
  const plan = seen[0]!.plan!;
  expect(plan.identity).toMatchObject({ rootSessionId: "session_root", rootTurnId: "turn_root", actorSessionId: "session_child",
    delegationChain: ["session_root", "session_child"], actorLabel: "reader (/root/reader)", callId: seen[0]!.callId });
  expect(plan.identity.attemptId).toMatch(/^attempt/);
  expect(plan.action).toMatchObject({ toolName: "probe", builtin: true, invocation: "direct" });
  expect(Object.isFrozen(plan)).toBe(true);
});

test("Bash plans carry the exact launch and the runner, not the executor, consumes the permit", async () => {
  const seen: ToolReviewRequest[] = [];
  let issuer!: ExecutionPermitIssuer;
  let consumedBeforeRunner: boolean | undefined;
  const runner: BashRunner = { async run(request) {
    consumedBeforeRunner = issuer.isConsumed(request.permit);
    issuer.consume(request.permit, { shell: { command: request.command, cwd: request.cwd, background: false, ...(request.env ? { env: request.env } : {}) } });
    return { exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 0, stderrBytes: 0,
      outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false };
  } };
  const state = setup([createBashTool({ runner })], allowWithPermit(() => issuer, seen));
  issuer = state.permits;
  const input = { command: "curl localhost:3000", sandbox_permissions: "require_escalated", justification: "needed",
    permission_targets: { network: [{ kind: "loopback", protocol: "tcp", port: 3000, operation: "connect" }] }, env: { A: "1" } };
  expect(await state.executor.execute({ ...ids, toolName: "bash", input })).toMatchObject({ status: "completed" });
  expect(consumedBeforeRunner).toBe(false);
  expect(seen[0]!.plan!.action.shell).toMatchObject({ command: "curl localhost:3000", background: false, envKeys: ["A"] });
  expect(seen[0]!.plan!.authority).toMatchObject({ sandbox: "require_escalated", justification: "needed",
    requested: { network: [{ kind: "loopback", port: 3000 }], write: [] } });
});

test("a pre-slot denial never executes and records the reviewer's reason", async () => {
  let executed = false;
  const state = setup([plain("probe", async () => { executed = true; return { title: "", output: "" }; })], {
    async preauthorize() { return { decision: "deny", source: "user", reason: "The user denied this action." }; },
    async review() { throw new Error("review must not run after a denial"); },
  });
  const result = await state.executor.execute({ ...ids, toolName: "probe", input: {} });
  expect(result).toMatchObject({ status: "failed", error: { message: expect.stringContaining("The user denied this action.") } });
  expect(executed).toBe(false);
  expect(state.events.some((event) => event.type === "tool.call_updated" && (event.payload.metadata as { review?: { source?: string } } | undefined)?.review?.source === "user")).toBe(true);
});

test("a human wait gives up the dispatch slot, reports waiting_for_approval, then re-acquires the slot", async () => {
  const order: string[] = [];
  let release!: () => void;
  const decided = new Promise<void>((resolve) => { release = resolve; });
  let issuer!: ExecutionPermitIssuer;
  const gate: ToolExecutionGate = {
    async preauthorize(request, _signal, hooks) {
      if (request.toolName !== "slow") return { decision: "continue" };
      const resume = await hooks!.approvalWait!();
      order.push("waiting");
      await decided;
      await resume();
      order.push("approved");
      return { decision: "continue" };
    },
    ...allowWithPermit(() => issuer),
  };
  const state = setup([
    plain("slow", async () => { order.push("slow ran"); return { title: "", output: "" }; }),
    plain("fast", async () => { order.push("fast ran"); release(); return { title: "", output: "" }; }),
  ], gate);
  issuer = state.permits;
  const scope = new ToolDispatchScope({ maxConcurrentCalls: 1 });
  const slow = state.executor.execute({ ...ids, toolName: "slow", input: {}, dispatchScope: scope });
  while (!order.includes("waiting")) await Bun.sleep(1);
  // The only slot is free while the human decides.
  await state.executor.execute({ ...ids, toolName: "fast", input: {}, dispatchScope: scope });
  expect((await slow).status).toBe("completed");
  expect(order).toEqual(["waiting", "fast ran", "approved", "slow ran"]);
  const statuses = state.events.flatMap((event) => event.type === "tool.call_updated" && event.payload.callId === (state.events.find((item) =>
    item.type === "tool.call_started" && item.payload.toolName === "slow")!.payload as { callId: ToolCallId }).callId ? [event.payload.status] : []);
  expect(statuses.indexOf("waiting_for_approval")).toBeGreaterThanOrEqual(0);
  expect(statuses.lastIndexOf("validating")).toBeGreaterThan(statuses.indexOf("waiting_for_approval"));
});

test("code_mode pauses its deadline while a nested call waits for a human decision", async () => {
  let issuer!: ExecutionPermitIssuer;
  const gate: ToolExecutionGate = {
    async preauthorize(request, _signal, hooks) {
      if (request.toolName !== "child") return { decision: "continue" };
      const resume = await hooks!.approvalWait!();
      await Bun.sleep(400);
      await resume();
      return { decision: "continue" };
    },
    ...allowWithPermit(() => issuer),
  };
  const state = setup([createCodeModeTool(), plain("child", async () => ({ title: "child", output: "child ok" }))], gate);
  issuer = state.permits;
  const result = await state.executor.execute({ ...ids, toolName: "code_mode",
    input: { code: 'const r = await tools.child({}); text(r.output);', timeoutMs: 150 } });
  expect(result).toMatchObject({ status: "completed", result: { output: "child ok" } });
});
