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
  extensions?: HostModule[]; actor?: { label: string }; onCard?: (card: HumanApprovalRequest) => void | Promise<void> } = {}) {
  let settings: ReviewSettings = { profile: options.profile ?? "request-approval", reviewInstructions: DEFAULT_REVIEW_INSTRUCTIONS, revision: 1, globalRevision: 1 };
  const cards: HumanApprovalRequest[] = [];
  let reviews = 0;
  const broker: HumanApprovalBroker = { async request(card) {
    cards.push(card);
    await options.onCard?.(card);
    const decision = options.decisions?.shift();
    return decision ? { status: "decided", decision } : { status: "unavailable", reason: "no client" };
  } };
  const coordinator = new PermissionCoordinator({ broker, capabilities: async () => AVAILABLE_TEST_CAPABILITIES,
    hardDeny: { homeDirectory: "/Users/me", username: "me" } });
  const module = createExecutionReviewModule({ coordinator, settings: () => settings, contextForRequest: async () => ({ evidence: {} }),
    model: { async *stream() {
      reviews++;
      const decision = options.reviewer?.shift() ?? "allow";
      yield { type: "text_delta", text: JSON.stringify({ decision, reason: `model ${decision}` }) };
      yield { type: "finish", reason: "stop" };
    } } });
  const modules = new HostModuleRegistry({ builtins: [module], modules: options.extensions ?? [] });
  const gate = createModuleExecutionGate({ modules, settings: () => settings, coordinator });
  const runs: string[] = [];
  const runner: BashRunner = { async run(request) {
    const grant = coordinator.permits.consume(request.permit, { shell: { command: request.command, cwd: request.cwd, background: false } });
    runs.push(`${request.command} [${grant.source}] ${grant.approved.network.map((target) => target.kind === "loopback" ? target.port : "").join(",")}`);
    return { exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 0, stderrBytes: 0,
      outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false };
  } };
  const registry = new InMemoryToolRegistry();
  const builtinTools = new BuiltinToolCatalog();
  builtinTools.register(registry, createBashTool({ runner }));
  const executor = new ToolExecutor({ registry, builtinTools, gate, permits: coordinator.permits, events: { publish: async () => {} },
    resolvePlanIdentity: async ({ sessionId, turnId }) => ({ rootSessionId: "session_root" as SessionId, rootTurnId: "turn_root" as TurnId,
      delegationChain: sessionId === "session_root" ? [sessionId] : ["session_root" as SessionId, sessionId],
      ...(options.actor && sessionId !== "session_root" ? { actorLabel: options.actor.label } : {}), ...(turnId ? {} : {}) }) });
  const guard = new ToolReviewFailureGuard();
  const scope = new ToolDispatchScope({ reviewFailures: guard });
  const run = (input: unknown, sessionId = "session_root") => executor.execute({ sessionId: sessionId as SessionId, turnId: "turn_actor" as TurnId,
    cwd: process.cwd(), toolName: "bash", input, dispatchScope: scope });
  return { run, cards, runs, guard, coordinator, get reviews() { return reviews; }, setSettings(next: Partial<ReviewSettings>) { settings = { ...settings, ...next }; } };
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
