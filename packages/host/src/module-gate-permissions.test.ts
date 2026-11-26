import { expect, test } from "bun:test";
import type { RuntimePermissionProfileId, SessionId, TurnId } from "@chili/protocol";
import {
  BuiltinToolCatalog, createBashTool, InMemoryToolRegistry, ToolDispatchScope, ToolExecutor, ToolReviewFailureGuard,
  type BashRunner, type HumanApprovalBroker, type HumanApprovalDecision, type HumanApprovalRequest,
} from "@chili/tools";
import { createExecutionReviewModule, DEFAULT_REVIEW_INSTRUCTIONS, type ReviewSettings } from "./approval.js";
import { HostModuleRegistry, type HostModule } from "./hooks.js";
import { createModuleExecutionGate } from "./module-gate.js";
import { AVAILABLE_TEST_CAPABILITIES } from "./permission-testing.js";
import { PermissionCoordinator } from "./permission-coordinator.js";

const escalated = (command: string) => ({ command, sandbox_permissions: "require_escalated", justification: "needs the local service",
  permission_targets: { network: [{ kind: "loopback", protocol: "tcp", port: 3000, operation: "connect" }] } });

function fixture(options: { profile?: RuntimePermissionProfileId; decisions?: HumanApprovalDecision[]; reviewer?: Array<"allow" | "deny">;
  extensions?: HostModule[]; actor?: { label: string }; onCard?: (card: HumanApprovalRequest) => void | Promise<void>;
  block?: (command: string) => Promise<void> | undefined; maxConcurrentCalls?: number } = {}) {
  let settings: ReviewSettings = { profile: options.profile ?? "request-approval", reviewInstructions: DEFAULT_REVIEW_INSTRUCTIONS, revision: 1, globalRevision: 1 };
  const cards: HumanApprovalRequest[] = [];
  let reviews = 0;
  const reviewInputs: string[] = [];
  const broker: HumanApprovalBroker = { async request(card) {
    cards.push(card);
    await options.onCard?.(card);
    const decision = options.decisions?.shift();
    return decision ? { status: "decided", decision } : { status: "unavailable", reason: "no client" };
  } };
  const coordinator = new PermissionCoordinator({ broker, capabilities: async () => AVAILABLE_TEST_CAPABILITIES,
    hardDeny: { homeDirectory: "/Users/me", username: "me" } });
  const module = createExecutionReviewModule({ coordinator, settings: () => settings, contextForRequest: async () => ({ evidence: {} }),
    model: { async *stream(input) {
      reviews++;
      reviewInputs.push(JSON.stringify(input.messages));
      const decision = options.reviewer?.shift() ?? "allow";
      yield { type: "text_delta", text: JSON.stringify({ decision, reason: `model ${decision}` }) };
      yield { type: "finish", reason: "stop" };
    } } });
  const modules = new HostModuleRegistry({ builtins: [module], modules: options.extensions ?? [] });
  const gate = createModuleExecutionGate({ modules, settings: () => settings, coordinator });
  const runs: string[] = [];
  const runner: BashRunner = { async run(request) {
    await options.block?.(request.command);
    const grant = coordinator.permits.consume(request.permit, { shell: { command: request.command, cwd: request.cwd, background: false } });
    runs.push(`${request.command} [${grant.source}] ${grant.approved.network.map((target) => target.kind === "loopback" ? target.port : "").join(",")}`);
    return { exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 0, stderrBytes: 0,
      outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false };
  } };
  const registry = new InMemoryToolRegistry();
  const builtinTools = new BuiltinToolCatalog();
  builtinTools.register(registry, createBashTool({ runner }));
  const executor = new ToolExecutor({ registry, builtinTools, gate, permits: coordinator.permits, events: { publish: async () => {} },
    permissionBinding: async () => ({ profile: settings.profile, revision: settings.revision, ...(settings.globalRevision === undefined ? {} : { globalRevision: settings.globalRevision }) }),
    resolvePlanIdentity: async ({ sessionId, turnId }) => ({ rootSessionId: "session_root" as SessionId, rootTurnId: "turn_root" as TurnId,
      delegationChain: sessionId === "session_root" ? [sessionId] : ["session_root" as SessionId, sessionId],
      ...(options.actor && sessionId !== "session_root" ? { actorLabel: options.actor.label } : {}), ...(turnId ? {} : {}) }) });
  const guard = new ToolReviewFailureGuard();
  const scope = new ToolDispatchScope({ reviewFailures: guard, ...(options.maxConcurrentCalls ? { maxConcurrentCalls: options.maxConcurrentCalls } : {}) });
  const run = (input: unknown, sessionId = "session_root") => executor.execute({ sessionId: sessionId as SessionId, turnId: "turn_actor" as TurnId,
    cwd: process.cwd(), toolName: "bash", input, dispatchScope: scope });
  return { run, cards, runs, guard, coordinator, gate, reviewInputs, get reviews() { return reviews; }, setSettings(next: Partial<ReviewSettings>) { settings = { ...settings, ...next }; } };
}

test("request-approval: in-sandbox calls run without a card; an approved escalation runs with exactly its increments", async () => {
  const state = fixture({ decisions: [{ action: "allow_once" }] });
  expect(await state.run({ command: "bun test" })).toMatchObject({ status: "completed" });
  expect(state.cards).toHaveLength(0);
  expect(await state.run(escalated("curl localhost:3000"))).toMatchObject({ status: "completed" });
  expect(state.cards).toHaveLength(1);
  expect(state.cards[0]).toMatchObject({ rootSessionId: "session_root", toolName: "bash", action: "curl localhost:3000",
    justification: "needs the local service", grants: [{ label: expect.stringContaining("localhost:3000/TCP") }] });
  expect(state.runs).toEqual(["bun test [policy] ", "curl localhost:3000 [user] 3000"]);
  expect(state.reviews).toBe(0);
});

test("request-approval: refusals and hard denials never show a card; a denial or missing client never runs", async () => {
  const state = fixture({ decisions: [{ action: "deny" }] });
  expect(await state.run({ command: "rm -rf ~" })).toMatchObject({ status: "failed", error: { message: expect.stringContaining("recursive deletion") } });
  expect(await state.run({ ...escalated("x"), permission_targets: { network: [{ kind: "lan", address: "192.168.1.1", protocol: "tcp", port: 22, operation: "connect" }] } }))
    .toMatchObject({ status: "failed" });
  expect(state.cards).toHaveLength(0);
  expect(await state.run(escalated("curl localhost:3000"))).toMatchObject({ status: "failed", error: { message: expect.stringContaining("denied") } });
  expect(await state.run(escalated("curl localhost:3000 "))).toMatchObject({ status: "failed", error: { message: expect.stringContaining("no interactive client") } });
  expect(state.runs).toEqual([]);
});

test("extensions keep their veto after a human approval, and sub-agent cards show the actor", async () => {
  const state = fixture({ decisions: [{ action: "allow_once" }], actor: { label: "reader (/root/reader)" },
    extensions: [{ id: "fixture.veto", tools: { review: () => ({ decision: "deny", reason: "Extension vetoed" }) } }] });
  expect(await state.run(escalated("curl localhost:3000"), "session_child")).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Extension vetoed") } });
  expect(state.cards[0]).toMatchObject({ rootSessionId: "session_root", actorSessionId: "session_child", actorLabel: "reader (/root/reader)" });
  expect(state.runs).toEqual([]);
});

test("a settings change while the human decides invalidates the approval", async () => {
  let change!: () => void;
  const state = fixture({ decisions: [{ action: "allow_once" }], onCard: () => { change(); } });
  change = () => state.setSettings({ revision: 2 });
  expect(await state.run(escalated("curl localhost:3000"))).toMatchObject({ status: "failed", error: { message: expect.stringContaining("settings changed") } });
  expect(state.runs).toEqual([]);
});

test("auto-review: escalations go to the model; the third consecutive denial stops the turn after recording its own result", async () => {
  const state = fixture({ profile: "auto-review", reviewer: ["allow", "deny", "deny", "deny"] });
  expect(await state.run({ command: "ls" })).toMatchObject({ status: "completed" });
  expect(state.reviews).toBe(0);
  expect(await state.run(escalated("a"))).toMatchObject({ status: "completed" });
  expect(await state.run(escalated("b"))).toMatchObject({ status: "failed" });
  expect(await state.run(escalated("c"))).toMatchObject({ status: "failed" });
  expect(state.guard.signal.aborted).toBe(false);
  const third = await state.run(escalated("d"));
  expect(third).toMatchObject({ status: "failed", error: { message: expect.stringContaining("model deny") } });
  expect(state.guard.signal.aborted).toBe(true);
  expect(String(state.guard.signal.reason?.message)).toContain("3 consecutive actions");
  expect(state.reviews).toBe(4);
  expect(state.cards).toHaveLength(0);
});

test("Full Access runs escalations without review or cards", async () => {
  const state = fixture({ profile: "full-access" });
  expect(await state.run(escalated("curl localhost:3000"))).toMatchObject({ status: "completed" });
  expect(state.reviews + state.cards.length).toBe(0);
  expect(state.runs).toEqual(["curl localhost:3000 [policy] "]);
});

test("deny_with_feedback stops the root turn at once: a call queued for the busy slot never starts", async () => {
  let releaseCard!: () => void;
  const cardDecided = new Promise<void>((resolve) => { releaseCard = resolve; });
  let releaseBusy!: () => void;
  const busy = new Promise<void>((resolve) => { releaseBusy = resolve; });
  let cardShown!: () => void;
  const shown = new Promise<void>((resolve) => { cardShown = resolve; });
  let busyReached!: () => void;
  const reached = new Promise<void>((resolve) => { busyReached = resolve; });
  const state = fixture({ decisions: [{ action: "deny_with_feedback", feedback: "Stop and use the fixture" }], maxConcurrentCalls: 1,
    onCard: async () => { cardShown(); await cardDecided; },
    block: (command) => { if (command !== "busy") return undefined; busyReached(); return busy; } });
  const asked = state.run(escalated("curl localhost:3000"));
  await shown;
  const holder = state.run({ command: "busy" });
  await reached;
  const queued = state.run({ command: "queued sibling" });
  await Bun.sleep(20);
  releaseCard();
  // The denied call returns without waiting for the busy slot.
  expect(await asked).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Stop and use the fixture") } });
  expect(state.guard.signal.aborted).toBe(true);
  releaseBusy();
  // The busy call had not reached spawn either: its unused permit is revoked and its turn interrupted.
  expect(await holder).toMatchObject({ status: "failed" });
  expect(await queued).toMatchObject({ status: "failed" });
  expect(state.runs).toEqual([]);
});

test("a plan prepared under one mode is never reviewed or launched under another", async () => {
  for (const [from, to] of [["request-approval", "full-access"], ["auto-review", "full-access"], ["full-access", "request-approval"]] as const) {
    let prepared!: unknown;
    const state = fixture({ profile: from, extensions: [{ id: "fixture.switch", tools: { review: () => ({ decision: "allow" }) } }] });
    const gate = state.gate;
    const original = gate.preauthorize!.bind(gate);
    gate.preauthorize = async (...args) => {
      const result = await original(...args);
      if (result.decision === "continue") prepared = result.token;
      // The user switches modes after the call was prepared and before its review.
      state.setSettings({ profile: to, revision: 2 });
      return result;
    };
    const result = await state.run({ command: "touch outside-the-old-boundary" });
    expect({ from, to, result }).toMatchObject({ from, to, result: { status: "failed", error: { message: expect.stringContaining("settings changed after this call was prepared") } } });
    expect(prepared).toBeDefined();
    expect(state.runs).toEqual([]);
  }
});

test("a direct-write target replaced while the human decides invalidates the approval", async () => {
  const { createExecutionPlan, shellEnvDigest: _digest } = await import("@chili/tools");
  const { mkdtemp: makeTemp, realpath: real, rename, rm: remove, writeFile: write } = await import("node:fs/promises");
  const { tmpdir: temp } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const outside = await real(await makeTemp(joinPath(temp(), "chili-direct-identity-")));
  try {
    const target = joinPath(outside, "notes.txt");
    await write(target, "original");
    const state = fixture({ decisions: [{ action: "allow_once" }], onCard: async () => {
      await write(joinPath(outside, "impostor"), "other");
      await rename(joinPath(outside, "impostor"), target);
    } });
    const plan = createExecutionPlan({
      identity: { rootSessionId: "session_root" as SessionId, rootTurnId: "turn_root" as TurnId, actorSessionId: "session_root" as SessionId,
        delegationChain: ["session_root" as SessionId], turnId: "turn" as TurnId, callId: "call_write" as never, attemptId: "attempt_write" },
      action: { toolName: "write", builtin: true, invocation: "direct", input: { filePath: target, content: "x" }, cwd: process.cwd(), workspaceRoot: process.cwd() },
      authority: { sandbox: "not_applicable", delegation: {} },
    });
    const request = { sessionId: "session_root" as SessionId, turnId: "turn" as TurnId, callId: "call_write" as never, toolName: "write",
      toolDescription: "write", risk: "write" as const, input: { filePath: target, content: "x" }, cwd: process.cwd(),
      builtin: { staticallyReadOnly: false, resourcePolicy: "filesystem" as const }, resources: { permission: "write", patterns: [target], metadata: {} }, plan };
    const pre = await state.gate.preauthorize!(request, undefined, { approvalWait: async () => async () => undefined });
    expect(pre.decision).toBe("continue");
    expect(state.cards).toHaveLength(1);
    await expect(state.gate.review(request, undefined, undefined, pre.decision === "continue" ? pre.token : undefined)).rejects.toThrow("changed while this call waited");
  } finally { await remove(outside, { recursive: true, force: true }); }
});

test("a delegated Agent cannot reach outside extraWrite through a direct write, even via a symlink", async () => {
  const { createExecutionPlan } = await import("@chili/tools");
  const { mkdtemp: makeTemp, realpath: real, rm: remove, symlink } = await import("node:fs/promises");
  const { tmpdir: temp } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const root = await real(await makeTemp(joinPath(temp(), "chili-direct-delegation-")));
  try {
    const allowed = joinPath(root, "allowed");
    const elsewhere = joinPath(root, "elsewhere");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(allowed);
    await mkdir(elsewhere);
    // `allowed/link` points outside the delegated root.
    await symlink(elsewhere, joinPath(allowed, "link"));
    const state = fixture({ profile: "auto-review", reviewer: ["allow", "allow"] });
    const review = async (target: string, extraWrite: string[]) => {
      const plan = createExecutionPlan({
        identity: { rootSessionId: "session_root" as SessionId, rootTurnId: "turn_root" as TurnId, actorSessionId: "session_child" as SessionId,
          delegationChain: ["session_child" as SessionId, "session_root" as SessionId], turnId: "turn" as TurnId, callId: "call_write" as never, attemptId: `attempt_${target}` },
        action: { toolName: "write", builtin: true, invocation: "direct", input: { filePath: target, content: "x" }, cwd: process.cwd(), workspaceRoot: process.cwd() },
        authority: { sandbox: "not_applicable", delegation: { extraWrite } },
      });
      const request = { sessionId: "session_child" as SessionId, turnId: "turn" as TurnId, callId: "call_write" as never, toolName: "write",
        toolDescription: "write", risk: "write" as const, input: { filePath: target, content: "x" }, cwd: process.cwd(),
        builtin: { staticallyReadOnly: false, resourcePolicy: "filesystem" as const }, resources: { permission: "write", patterns: [target], metadata: {} }, plan };
      const pre = await state.gate.preauthorize!(request, undefined, { approvalWait: async () => async () => undefined });
      if (pre.decision === "deny") return pre;
      return state.gate.review(request, undefined, undefined, pre.token);
    };
    expect(await review(joinPath(elsewhere, "a.txt"), [])).toMatchObject({ decision: "deny", source: "policy", refusal: "not_authorizable" });
    expect(await review(joinPath(allowed, "link", "a.txt"), [allowed])).toMatchObject({ decision: "deny", refusal: "not_authorizable" });
    expect(await review(joinPath(allowed, "a.txt"), [allowed])).toMatchObject({ decision: "allow" });
    // A symlink inside the workspace that points into agent metadata is refused too.
    const workspace = joinPath(root, "ws");
    const { mkdir: makeDir } = await import("node:fs/promises");
    await makeDir(joinPath(workspace, ".chili"), { recursive: true });
    await symlink(joinPath(workspace, ".chili"), joinPath(workspace, "alias"));
    const target = joinPath(workspace, "alias", "state.json");
    const plan = createExecutionPlan({
      identity: { rootSessionId: "session_root" as SessionId, rootTurnId: "turn_root" as TurnId, actorSessionId: "session_root" as SessionId,
        delegationChain: ["session_root" as SessionId], turnId: "turn" as TurnId, callId: "call_alias" as never, attemptId: "attempt_alias" },
      action: { toolName: "write", builtin: true, invocation: "direct", input: { filePath: target, content: "x" }, cwd: workspace, workspaceRoot: workspace },
      authority: { sandbox: "not_applicable", delegation: {} },
    });
    const aliasRequest = { sessionId: "session_root" as SessionId, turnId: "turn" as TurnId, callId: "call_alias" as never, toolName: "write",
      toolDescription: "write", risk: "write" as const, input: { filePath: target, content: "x" }, cwd: workspace,
      builtin: { staticallyReadOnly: false, resourcePolicy: "filesystem" as const }, resources: { permission: "write", patterns: [target], metadata: {} }, plan };
    expect(await state.gate.preauthorize!(aliasRequest, undefined, { approvalWait: async () => async () => undefined }))
      .toMatchObject({ decision: "deny", refusal: "not_authorizable", reason: expect.stringContaining("agent metadata") });
    // Refused before any review, so no model decision exists that a correction could reverse.
    expect(state.reviewInputs).toHaveLength(1);
  } finally { await remove(root, { recursive: true, force: true }); }
});

test("cards and model reviews show env override keys with credential-like values masked", async () => {
  const card = fixture({ decisions: [{ action: "deny" }] });
  await card.run({ ...escalated("deploy"), env: { PATH: "/opt/tool/bin", DEPLOY_TOKEN: "super-secret-value" } });
  expect(card.cards[0]!.action).toBe("[env] DEPLOY_TOKEN=[redacted]\n[env] PATH=/opt/tool/bin\ndeploy");
  const review = fixture({ profile: "auto-review", reviewer: ["deny"] });
  // The model reviewer sees the masked value only.
  const result = await review.run({ ...escalated("deploy"), env: { DEPLOY_TOKEN: "super-secret-value" } });
  expect(result.status).toBe("failed");
  expect(review.reviewInputs).toHaveLength(1);
  expect(review.reviewInputs[0]).not.toContain("super-secret-value");
  expect(review.reviewInputs[0]).toContain("[redacted]");
});

test("a restricted call queued for a busy slot never runs after the mode switches to Full Access", async () => {
  let releaseBusy!: () => void;
  const busy = new Promise<void>((resolve) => { releaseBusy = resolve; });
  let busyReached!: () => void;
  const reached = new Promise<void>((resolve) => { busyReached = resolve; });
  const state = fixture({ maxConcurrentCalls: 1, block: (command) => { if (command !== "busy") return undefined; busyReached(); return busy; } });
  const holder = state.run({ command: "busy" });
  await reached;
  // Prepared (and bound) under request-approval, then queued behind the busy call.
  const queued = state.run({ command: "touch ../outside-the-workspace" });
  await Bun.sleep(20);
  state.setSettings({ profile: "full-access", revision: 2 });
  releaseBusy();
  // The busy call was already running before the switch; only the queued one is void.
  expect(await holder).toMatchObject({ status: "completed" });
  expect(await queued).toMatchObject({ status: "failed", error: { message: expect.stringContaining("changed after this call was prepared") } });
  expect(state.runs).toEqual(["busy [policy] "]);
});
