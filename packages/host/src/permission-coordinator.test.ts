import { expect, test } from "bun:test";
import type { SessionId, ToolCallId, TurnId } from "@chili/protocol";
import {
  createExecutionPlan, EMPTY_PERMISSION_TARGETS, HumanApprovalClosedError, shellEnvDigest, ToolReviewFailureGuard,
  type ExecutionAssessment, type HumanApprovalBroker, type HumanApprovalOutcome, type HumanApprovalRequest, type ToolReviewRequest,
} from "@chili/tools";
import { PermissionCoordinator, ReviewDenialBreaker } from "./permission-coordinator.js";

const root = "session_root" as SessionId;
const turn = "turn_root" as TurnId;

test("the denial breaker trips on 3 consecutive or 10 of the last 50 model denials, once per root turn", () => {
  const consecutive = new ReviewDenialBreaker();
  expect([1, 2, 3, 4].map((n) => consecutive.record(root, turn, `d${n}`, true).trip)).toEqual([false, false, true, false]);
  // Duplicate decision ids do not count twice; a new human turn starts fresh.
  const fresh = new ReviewDenialBreaker();
  fresh.record(root, turn, "same", true); fresh.record(root, turn, "same", true);
  expect(fresh.record(root, turn, "other", true).trip).toBe(false);
  expect(fresh.record(root, "turn_next" as TurnId, "n1", true)).toMatchObject({ trip: false, consecutive: 1 });

  const windowed = new ReviewDenialBreaker();
  const trips: number[] = [];
  for (let index = 1; index <= 30; index++) {
    // deny, deny, allow … never three in a row; the 10th denial trips the window.
    const denied = index % 3 !== 0;
    if (windowed.record(root, turn, `w${index}`, denied).trip) trips.push(index);
  }
  expect(trips).toEqual([14]);

  // A denial leaving the 50-decision window no longer counts.
  const sliding = new ReviewDenialBreaker();
  for (let index = 0; index < 9; index++) sliding.record(root, turn, `early${index}`, true) && sliding.record(root, turn, `allow${index}`, false);
  for (let index = 0; index < 9; index++) sliding.record(root, turn, `allow${index}`, false);
  for (let index = 0; index < 50; index++) sliding.record(root, turn, `filler${index}`, false);
  expect(sliding.record(root, turn, "late", true)).toMatchObject({ trip: false, recentDenials: 1 });
});

function request(command: string, options: { actor?: SessionId; label?: string } = {}): ToolReviewRequest {
  const actor = options.actor ?? root;
  const plan = createExecutionPlan({
    identity: { rootSessionId: root, rootTurnId: turn, actorSessionId: actor, delegationChain: actor === root ? [root] : [root, actor],
      ...(options.label ? { actorLabel: options.label } : {}), turnId: "turn_actor" as TurnId, callId: `call_${crypto.randomUUID()}` as ToolCallId, attemptId: crypto.randomUUID() },
    action: { toolName: "bash", builtin: true, invocation: "direct", input: { command }, cwd: "/repo", workspaceRoot: "/repo",
      shell: { command, background: false, envDigest: shellEnvDigest(undefined), envKeys: [] } },
    authority: { sandbox: "require_escalated", justification: "tests", requested: EMPTY_PERMISSION_TARGETS, delegation: {} },
  });
  return { sessionId: actor, turnId: "turn_actor" as TurnId, callId: plan.identity.callId, toolName: "bash", toolDescription: "bash",
    risk: "execute", input: { command }, cwd: "/repo", plan };
}

const escalation: Extract<ExecutionAssessment, { kind: "escalation" }> = { kind: "escalation", reason: "tests", requested: EMPTY_PERMISSION_TARGETS, grants: [] };
const settings = { revision: 1, globalRevision: 1 };

function broker(outcomes: Array<HumanApprovalOutcome | Error>) {
  const cards: HumanApprovalRequest[] = [];
  const value: HumanApprovalBroker = { async request(card) {
    cards.push(card);
    const next = outcomes.shift();
    if (next instanceof Error) throw next;
    return next ?? { status: "unavailable", reason: "none" };
  } };
  return { value, cards };
}

test("human decisions: once, exact session memory bound to actor and settings, deny and unavailable", async () => {
  const fake = broker([
    { status: "decided", decision: { action: "allow_once" } },
    { status: "decided", decision: { action: "allow_session" } },
    { status: "decided", decision: { action: "deny" } },
    { status: "decided", decision: { action: "allow_always" } },
  ]);
  let waits = 0;
  const coordinator = new PermissionCoordinator({ broker: fake.value });
  const hooks = { approvalWait: async () => { waits++; return async () => undefined; } };
  expect(await coordinator.requestHuman(request("a"), escalation, settings, undefined, hooks)).toMatchObject({ kind: "approved", scope: "once" });
  expect(await coordinator.requestHuman(request("a"), escalation, settings, undefined, hooks)).toMatchObject({ kind: "approved", scope: "session" });
  expect(await coordinator.requestHuman(request("a"), escalation, settings, undefined, hooks)).toMatchObject({ kind: "approved", scope: "memory" });
  expect(fake.cards).toHaveLength(2);
  // Memory never matches another command, another actor or another settings revision.
  expect(await coordinator.requestHuman(request("a "), escalation, settings, undefined, hooks)).toMatchObject({ kind: "denied", reason: "The user denied this action." });
  expect(await coordinator.requestHuman(request("a", { actor: "session_child" as SessionId }), escalation, settings, undefined, hooks))
    .toMatchObject({ kind: "denied", reason: expect.stringContaining("did not offer") });
  expect(await coordinator.requestHuman(request("a"), escalation, { ...settings, revision: 2 }, undefined, hooks)).toMatchObject({ kind: "denied" });
  expect(fake.cards).toHaveLength(5);
  expect(waits).toBe(5);
  expect(fake.cards[0]).toMatchObject({ rootSessionId: root, rootTurnId: turn, toolName: "bash", action: "a", cwd: "/repo",
    justification: "tests", options: ["allow_once", "allow_session", "deny", "deny_with_feedback"] });
  expect(await new PermissionCoordinator().requestHuman(request("a"), escalation, settings, undefined)).toMatchObject({
    kind: "denied", reason: expect.stringContaining("no interactive client") });
  coordinator.forgetSession(root);
  const after = broker([{ status: "decided", decision: { action: "deny" } }]);
  expect(await new PermissionCoordinator({ broker: after.value }).requestHuman(request("a"), escalation, settings, undefined)).toMatchObject({ kind: "denied" });
});

test("deny_with_feedback interrupts every guard of the root turn, revokes unused permits and delivers the feedback", async () => {
  const feedback: string[] = [];
  const fake = broker([{ status: "decided", decision: { action: "deny_with_feedback", feedback: "Use the mock server" } }]);
  const coordinator = new PermissionCoordinator({ broker: fake.value, onDenyWithFeedback: (input) => { feedback.push(input.feedback); } });
  const rootGuard = new ToolReviewFailureGuard();
  const childGuard = new ToolReviewFailureGuard();
  coordinator.track(request("root call"), rootGuard);
  coordinator.track(request("child call", { actor: "session_child" as SessionId }), childGuard);
  const pending = coordinator.issuePermit({ plan: request("other").plan!, profile: "request-approval", source: "user", approved: EMPTY_PERMISSION_TARGETS });
  expect(await coordinator.requestHuman(request("blocked"), escalation, settings, undefined)).toMatchObject({
    kind: "denied", reason: expect.stringContaining("Use the mock server") });
  expect(rootGuard.signal.aborted && childGuard.signal.aborted).toBe(true);
  expect(() => coordinator.permits.inspect(pending)).toThrow("revoked");
  expect(feedback).toEqual(["Use the mock server"]);
  // A guard joining the interrupted turn later is stopped immediately.
  const late = new ToolReviewFailureGuard();
  expect(coordinator.track(request("late"), late)?.message).toContain("Use the mock server");
  expect(late.signal.aborted).toBe(true);
});

test("closed approvals and oversized actions never run; cancellation propagates", async () => {
  const closed = broker([new HumanApprovalClosedError("session_closed")]);
  expect(await new PermissionCoordinator({ broker: closed.value }).requestHuman(request("a"), escalation, settings, undefined))
    .toMatchObject({ kind: "denied", reason: expect.stringContaining("conversation was closed") });
  const big = broker([]);
  expect(await new PermissionCoordinator({ broker: big.value }).requestHuman(request("x".repeat(100_001)), escalation, settings, undefined))
    .toMatchObject({ kind: "denied", reason: expect.stringContaining("too large") });
  expect(big.cards).toHaveLength(0);
  const controller = new AbortController();
  controller.abort(new Error("turn cancelled"));
  await expect(new PermissionCoordinator({ broker: broker([]).value }).requestHuman(request("a"), escalation, settings, controller.signal))
    .rejects.toThrow("turn cancelled");
});

test("MCP escalations use the MCP runtime's scoped approval path and its session grants", async () => {
  const fake = broker([]);
  const remembered = new Set<string>();
  const calls: Array<{ options: readonly string[]; target: unknown }> = [];
  const mcp = {
    sessionApprovals: { has: (target: { identity: string; tool: string }) => remembered.has(`${target.identity}/${target.tool}`) },
    async requestToolApproval(_broker: HumanApprovalBroker, card: HumanApprovalRequest, target: { server: string; tool: string; identity: string }) {
      calls.push({ options: card.options, target });
      remembered.add(`${target.identity}/${target.tool}`);
      return { status: "decided", decision: { action: "allow_session" } } as const;
    },
  };
  const coordinator = new PermissionCoordinator({ broker: fake.value, mcp: () => mcp });
  const target = { server: "docs", tool: "search", identity: "id1", route: "review" as const };
  expect(await coordinator.requestHuman(request("docs/search"), { ...escalation, mcp: target }, settings, undefined)).toMatchObject({ kind: "approved", scope: "session" });
  expect(calls).toHaveLength(1);
  expect(fake.cards).toHaveLength(0);
  const mcpRequest: ToolReviewRequest = { ...request("docs/search"), toolName: "docs__search", risk: "read",
    resources: { permission: "mcp", patterns: ["docs/search"], metadata: { server: "docs", tool: "search", resourceIdentity: "id1", annotationSource: "tools/list", approval: { route: "review", reason: "r" } } } };
  expect(await coordinator.assess(mcpRequest, "request-approval")).toMatchObject({ kind: "sandboxed", reason: expect.stringContaining("for this session") });
  expect(await new PermissionCoordinator({ broker: fake.value }).requestHuman(request("docs/search"), { ...escalation, mcp: target }, settings, undefined))
    .toMatchObject({ kind: "denied", reason: expect.stringContaining("MCP runtime is not available") });
});

test("loopback grants are held from approval until the permit lapses or its process tree has ended", () => {
  const coordinator = new PermissionCoordinator();
  const loopback = (port: number) => ({ network: [{ kind: "loopback" as const, protocol: "tcp" as const, port, operation: "connect" as const }], write: [] });
  const unused = coordinator.issuePermit({ plan: request("curl").plan!, profile: "request-approval", source: "user", approved: loopback(4000) });
  const running = coordinator.issuePermit({ plan: request("serve").plan!, profile: "request-approval", source: "user", approved: loopback(4001) });
  expect(coordinator.activeLoopbackPorts()).toEqual([4000, 4001]);
  // The permit becomes a process tree: the port stays held however long the tree runs.
  const launch = coordinator.beginLaunch({ rootSessionId: root, profile: "request-approval", permitId: running.permitId });
  coordinator.permits.consume(running);
  coordinator.permits.revoke(unused, "test");
  expect(coordinator.activeLoopbackPorts()).toEqual([4001]);
  launch.end();
  expect(coordinator.activeLoopbackPorts()).toEqual([]);
});

test("loopback increments to any Host-owned port are not authorizable and never reach a card", async () => {
  const { reserveHostOwnedPort } = await import("@chili/core");
  const { AVAILABLE_TEST_CAPABILITIES } = await import("./permission-testing.js");
  const release = reserveHostOwnedPort(45_321);
  try {
    const coordinator = new PermissionCoordinator({ capabilities: async () => AVAILABLE_TEST_CAPABILITIES, hostOwnedPorts: () => [45_322] });
    for (const port of [45_321, 45_322]) {
      const call = request(`curl localhost:${port}`);
      const plan = createExecutionPlan({ ...call.plan!, identity: call.plan!.identity, action: call.plan!.action,
        authority: { ...call.plan!.authority, requested: { network: [{ kind: "loopback", protocol: "tcp", port, operation: "connect" }], write: [] } } });
      const assessment = await coordinator.assess({ ...call, builtin: { staticallyReadOnly: false, resourcePolicy: "process" }, plan }, "request-approval");
      expect(assessment).toMatchObject({ kind: "refused", refusal: "not_authorizable", reason: expect.stringContaining("belongs to Chili") });
    }
  } finally { release(); }
});

test("breaker counts are per (root, turn): interleaved decisions of another turn never reset them", () => {
  const breaker = new ReviewDenialBreaker();
  const other = "turn_other" as TurnId;
  expect(breaker.record(root, turn, "a1", true).trip).toBe(false);
  expect(breaker.record(root, other, "b1", false).trip).toBe(false);
  expect(breaker.record(root, turn, "a2", true).trip).toBe(false);
  expect(breaker.record(root, other, "b2", false).trip).toBe(false);
  expect(breaker.record(root, turn, "a3", true)).toMatchObject({ trip: true, consecutive: 3 });
});

test("an admitted agent_spawn / agent_send lets the child inherit the caller's root turn", async () => {
  const { delegatedAgentInput } = await import("@chili/core");
  const coordinator = new PermissionCoordinator();
  const spawn = request("unused");
  const spawnPlan = createExecutionPlan({ identity: spawn.plan!.identity, action: { ...spawn.plan!.action, toolName: "agent_spawn", input: { name: "reader", prompt: "go" } }, authority: spawn.plan!.authority });
  coordinator.recordDelegation(spawnPlan);
  const child = delegatedAgentInput("spawn", root, spawnPlan.identity.callId);
  expect(coordinator.inheritedRootTurn(child.sessionId, child.submissionId)).toBe(turn);
  const sendPlan = createExecutionPlan({ identity: { ...spawn.plan!.identity, callId: "call_send" as ToolCallId }, action: { ...spawn.plan!.action, toolName: "agent_send", input: { agentId: child.sessionId, text: "more" } }, authority: spawn.plan!.authority });
  coordinator.recordDelegation(sendPlan);
  const sent = delegatedAgentInput("send", root, "call_send", child.sessionId);
  expect(coordinator.inheritedRootTurn(sent.sessionId, sent.submissionId)).toBe(turn);
});

test("feedback is delivered even though the interruption aborts the call's own wait signal", async () => {
  const feedback: string[] = [];
  const fake = broker([{ status: "decided", decision: { action: "deny_with_feedback", feedback: "Try the fixture" } }]);
  const coordinator = new PermissionCoordinator({ broker: fake.value, onDenyWithFeedback: (input) => { feedback.push(input.feedback); } });
  const guard = new ToolReviewFailureGuard();
  const call = request("blocked");
  coordinator.track(call, guard);
  expect(await coordinator.requestHuman(call, escalation, settings, guard.signal)).toMatchObject({ kind: "denied" });
  expect(feedback).toEqual(["Try the fixture"]);
});

test("restricted Bash refuses a workspace that is an alias of the home directory", async () => {
  const { mkdtemp, mkdir: makeDir, realpath, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { AVAILABLE_TEST_CAPABILITIES } = await import("./permission-testing.js");
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-home-alias-")));
  try {
    const home = join(root, "me");
    await makeDir(home);
    await symlink(home, join(root, "alias"));
    const coordinator = new PermissionCoordinator({ capabilities: async () => AVAILABLE_TEST_CAPABILITIES, hardDeny: { homeDirectory: home } });
    const call = request("ls");
    const plan = createExecutionPlan({ identity: call.plan!.identity, action: { ...call.plan!.action, cwd: join(root, "alias"), workspaceRoot: join(root, "alias") },
      authority: { ...call.plan!.authority, sandbox: "use_default" } });
    expect(await coordinator.assess({ ...call, builtin: { staticallyReadOnly: false, resourcePolicy: "process" }, plan }, "request-approval"))
      .toMatchObject({ kind: "refused", refusal: "not_authorizable", reason: expect.stringContaining("home directory") });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an active root turn keeps its breaker counts across many newer turns; only idle turns are pruned", async () => {
  const { TurnActivity } = await import("./permission-coordinator.js");
  let now = 0;
  const activity = new TurnActivity(() => now);
  const breaker = new ReviewDenialBreaker(activity);
  const longTurn = "turn_long" as TurnId;
  breaker.record(root, longTurn, "l1", true);
  breaker.record(root, longTurn, "l2", true);
  const running = activity.enter(root, longTurn); // a sub-agent or process of this turn is still working
  now += 60 * 60_000;
  for (let index = 0; index < 40; index++) breaker.record(root, `turn_${index}` as TurnId, `n${index}`, false);
  expect(breaker.record(root, longTurn, "l3", true)).toMatchObject({ trip: true, consecutive: 3 });
  running();
  // Once ended and idle, an old turn is pruned and starts from zero if seen again.
  const idle = "turn_idle" as TurnId;
  breaker.record(root, idle, "i1", true);
  now += 60 * 60_000;
  for (let index = 0; index < 40; index++) breaker.record(root, `turn_later_${index}` as TurnId, `m${index}`, false);
  expect(breaker.record(root, idle, "i2", true)).toMatchObject({ consecutive: 1 });
});
