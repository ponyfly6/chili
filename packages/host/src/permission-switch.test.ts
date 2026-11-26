import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRouter } from "@chili/core";
import type { SessionId, ToolCallId, TurnId } from "@chili/protocol";
import { createExecutionPlan, shellEnvDigest, type ToolReviewRequest } from "@chili/tools";
import { createChiliHost } from "./host.js";
import { AVAILABLE_TEST_CAPABILITIES, fakeSandboxBackend, issueTestPermit } from "./permission-testing.js";
import { PermissionCoordinator, PermissionTighteningIncompleteError, runReclaimSteps } from "./permission-coordinator.js";

test("leaving Full Access ends host processes started under it before the switch is reported", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-permission-switch-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  let calls = 0;
  const model: ModelRouter = { async *stream() {
    if (calls++ === 0) {
      yield { type: "tool_call", name: "bash", input: { command: "sleep 30", background: true } };
      yield { type: "finish", reason: "tool_use" };
      return;
    }
    yield { type: "text_delta", text: "started" };
    yield { type: "finish", reason: "stop" };
  } };
  const processEvents: Array<{ type: string; status: string | undefined }> = [];
  const host = await createChiliHost({ cwd, chiliHome: join(root, "home"), modelRouter: model, permissionProfile: "full-access",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, sandboxBackend: fakeSandboxBackend(),
    modules: [{ id: "fixture.processes", runtime: { eventTypes: ["process.started", "process.settled"],
      event: (event) => { processEvents.push({ type: event.type, status: (event.payload as { status?: string }).status }); } } }] });
  try {
    const sessionId = (await host.service.createSession()).sessionId as SessionId;
    expect((await host.service.submitPrompt({ sessionId, text: "start a server" })).status).toBe("completed");
    expect(processEvents).toEqual([{ type: "process.started", status: "running" }]);
    const current = await host.permissions.getSession(sessionId);
    await host.permissions.setSession(sessionId, "auto-review", { expectedRevision: current.revision, idempotencyKey: crypto.randomUUID() });
    // setSession resolved only after the Full Access process tree ended.
    expect(processEvents.map((event) => event.type)).toEqual(["process.started", "process.settled"]);
    expect(processEvents[1]!.status).not.toBe("running");
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

test("an idempotent retry of a tightening mode change waits until the old process trees ended", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-permission-retry-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  let calls = 0;
  const model: ModelRouter = { async *stream() {
    if (calls++ === 0) {
      // Ignores SIGTERM for a moment, so the tightening takes a while.
      yield { type: "tool_call", name: "bash", input: { command: "trap '' TERM; sleep 30", background: true } };
      yield { type: "finish", reason: "tool_use" };
      return;
    }
    yield { type: "finish", reason: "stop" };
  } };
  const settled: number[] = [];
  const host = await createChiliHost({ cwd, chiliHome: join(root, "home"), modelRouter: model, permissionProfile: "full-access",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, sandboxBackend: fakeSandboxBackend(),
    modules: [{ id: "fixture.settled", runtime: { eventTypes: ["process.settled"], event: () => { settled.push(Date.now()); } } }] });
  try {
    const sessionId = (await host.service.createSession()).sessionId as SessionId;
    await host.service.submitPrompt({ sessionId, text: "start" });
    const current = await host.permissions.getSession(sessionId);
    const condition = { expectedRevision: current.revision, idempotencyKey: "tighten-once" };
    const first = host.permissions.setSession(sessionId, "auto-review", condition);
    await Bun.sleep(20);
    // The retry (same key) must not report success before the first change finished cleaning up.
    await host.permissions.setSession(sessionId, "auto-review", condition);
    expect(settled).toHaveLength(1);
    await first;
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

test("reclaim steps never short-circuit: a failing MCP step still ends the Bash trees, and both failures are reported (4th review §3)", async () => {
  const coordinator = new PermissionCoordinator({ reclaimTimeoutMs: 5_000 });
  const root = "root_reclaim" as SessionId;
  const launch = coordinator.beginLaunch({ rootSessionId: root, profile: "full-access" });
  launch.signal.addEventListener("abort", () => launch.end(), { once: true });
  const error = await runReclaimSteps([
    () => { throw new Error("MCP server did not stop"); },
    () => coordinator.permissionModeChanged({ rootSessionId: root, previous: "full-access", next: "auto-review" }),
  ]).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(PermissionTighteningIncompleteError);
  expect((error as Error).message).toContain("MCP server did not stop");
  // The MCP failure did not stop the Bash step.
  expect(launch.signal.aborted).toBe(true);
  expect(coordinator.pendingCleanup(root)).toBe(0);
});

test("a reclaim that times out cuts proxy leases and forwarding at once, records the tree, and a retry continues it (4th review §3)", async () => {
  const coordinator = new PermissionCoordinator({ reclaimTimeoutMs: 50 });
  const root = "root_timeout" as SessionId;
  // A permit issued under the old version, unused: the change revokes it even though the reclaim stays incomplete.
  const old = issueTestPermit(coordinator.permits, { command: "ls", cwd: "/repo", sessionId: root, profile: "auto-review" });
  const launch = coordinator.beginLaunch({ rootSessionId: root, profile: "auto-review" });
  launch.useSessionLoopback();
  const forced: string[] = [];
  launch.onForceClose(() => forced.push("lease severed"));
  // The tree ignores the abort for now.
  const change = { rootSessionId: root, previous: "auto-review" as const, next: "auto-review" as const, loopback: { previous: true, next: false } };
  await expect(coordinator.permissionModeChanged(change)).rejects.toThrow("did not stop within");
  expect(forced).toEqual(["lease severed"]);
  expect(coordinator.pendingCleanup(root)).toBe(1);
  expect(() => coordinator.permits.inspect(old)).toThrow();
  // A later tightening of the root, even an unrelated one, retries the recorded tree: kill and cut again, then wait.
  await expect(coordinator.permissionModeChanged({ rootSessionId: root, previous: "auto-review", next: "request-approval" })).rejects.toThrow("did not stop within");
  expect(forced).toEqual(["lease severed", "lease severed", "lease severed"]);
  launch.end();
  await coordinator.permissionModeChanged({ rootSessionId: root, previous: "request-approval", next: "request-approval" });
  expect(coordinator.pendingCleanup(root)).toBe(0);
});

test("a tightening whose reclaim fails is marked incomplete; the retried request continues it and succeeds only once done (4th review §3)", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-permission-incomplete-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  // Ignores SIGTERM: the reclaim cannot finish within the (shortened) timeout.
  const queue: Record<string, unknown>[] = [{ command: "trap '' TERM; sleep 30", background: true }];
  const model: ModelRouter = { async *stream() {
    const next = queue.shift();
    if (next) {
      yield { type: "tool_call", name: "bash", input: next };
      yield { type: "finish", reason: "tool_use" };
      return;
    }
    yield { type: "finish", reason: "stop" };
  } };
  const settled: string[] = [];
  const finished: { status: string; output: string }[] = [];
  const host = await createChiliHost({ cwd, chiliHome: join(root, "home"), modelRouter: model, permissionProfile: "full-access",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, permissionReclaimTimeoutMs: 100,
    // Runs the command directly, so the new mode's launches can be observed end to end.
    sandboxBackend: { ...fakeSandboxBackend(), prepareLaunch: async (launch) => ({ backend: "macos-seatbelt", executable: launch.argv[0]!,
      args: launch.argv.slice(1), env: launch.env, cwd: launch.cwd, grants: [], cleanup: async () => {} }) },
    modules: [{ id: "fixture.settled", runtime: { eventTypes: ["process.settled", "tool.call_finished"], event: (event) => {
      if (event.type === "process.settled") settled.push(String((event.payload as { status?: string }).status));
      else finished.push({ status: String((event.payload as { status?: string }).status), output: String((event.payload as { output?: string }).output ?? "") + String((event.payload as { error?: string }).error ?? "") });
    } } }] });
  try {
    const sessionId = (await host.service.createSession()).sessionId as SessionId;
    await host.service.submitPrompt({ sessionId, text: "start" });
    const current = await host.permissions.getSession(sessionId);
    const condition = { expectedRevision: current.revision, idempotencyKey: "tighten-incomplete" };
    const failed = await host.permissions.setSession(sessionId, "auto-review", condition).catch((error: unknown) => error);
    expect((failed as Error).name).toBe("PermissionTighteningIncompleteError");
    expect((failed as Error).message).toContain("did not stop within");
    // The change is durable, and the session says its tightening is incomplete.
    const marked = await host.permissions.getSession(sessionId);
    expect(marked.profile).toBe("auto-review");
    expect(marked.tighteningIncomplete).toContain("did not stop within");
    // Meanwhile commands under the new (stricter) version run normally, in its sandbox.
    queue.push({ command: "printf new-version" });
    await host.service.submitPrompt({ sessionId, text: "run under the new mode" });
    expect(finished.at(-1)).toMatchObject({ status: "completed", output: expect.stringContaining("new-version") });
    // Retrying the same request continues the reclaim; it succeeds once the tree has ended.
    for (let attempt = 0; attempt < 100 && !settled.length; attempt++) await Bun.sleep(100);
    expect(settled).toHaveLength(1);
    const retried = await host.permissions.setSession(sessionId, "auto-review", condition);
    expect(retried.tighteningIncomplete).toBeUndefined();
    expect((await host.permissions.getSession(sessionId)).tighteningIncomplete).toBeUndefined();
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

test("an explicit Bash write inside a protected object is not authorizable before any card; the exact Git control object stays approvable (round 6 §2)", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-protected-write-")));
  try {
    const workspace = join(root, "repo");
    await mkdir(workspace);
    Bun.spawnSync(["git", "init", "-q", workspace]);
    const chiliHome = join(root, "home");
    await mkdir(join(chiliHome, "memory"), { recursive: true });
    const coordinator = new PermissionCoordinator({ chiliHome, capabilities: async () => AVAILABLE_TEST_CAPABILITIES });
    const request = (path: string, kind: "file" | "tree" = "file"): ToolReviewRequest => {
      const targets = { network: [], write: [{ path, kind }] };
      const plan = createExecutionPlan({
        identity: { rootSessionId: "root" as SessionId, rootTurnId: "turn" as TurnId, actorSessionId: "root" as SessionId, delegationChain: ["root" as SessionId],
          turnId: "turn" as TurnId, callId: "call" as ToolCallId, attemptId: "attempt" },
        action: { toolName: "bash", builtin: true, invocation: "direct", input: { command: "x" }, cwd: workspace, workspaceRoot: workspace,
          shell: { command: "x", background: false, envDigest: shellEnvDigest(undefined), envKeys: [] } },
        authority: { sandbox: "require_escalated", justification: "needed", requested: targets, delegation: {} },
      });
      return { sessionId: "root" as SessionId, turnId: "turn" as TurnId, callId: "call" as ToolCallId, toolName: "bash", toolDescription: "bash",
        risk: "execute", input: { command: "x" }, cwd: workspace, builtin: { staticallyReadOnly: false, resourcePolicy: "process" }, plan };
    };
    for (const path of [join(workspace, ".git", "hooks", "pre-commit"), join(chiliHome, "sessions", "x.json")]) {
      expect(await coordinator.assess(request(path), "request-approval")).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
    }
    expect(await coordinator.assess(request(join(workspace, ".git", "config")), "request-approval")).toMatchObject({ kind: "escalation" });
    expect(await coordinator.assess(request(join(chiliHome, "memory", "notes.md")), "request-approval")).toMatchObject({ kind: "escalation" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
