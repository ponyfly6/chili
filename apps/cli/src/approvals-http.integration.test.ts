import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import type { ApprovalDecisionAction, ChiliEvent, SessionId, ToolCallId, TurnId } from "@chili/protocol";
import { HttpRuntimeClient, RuntimeHttpError } from "@chili/sdk";
import { startRuntimeHttpServer } from "@chili/server";
import { DeferredApprovalQueue, type HumanApprovalRequest } from "@chili/tools";
import { createCliHarness, type CliHarness } from "./harness.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

interface Fixture {
  harness: CliHarness;
  client: HttpRuntimeClient;
  root: SessionId;
  events: ChiliEvent[];
  attach(): Promise<AbortController>;
  gate(overrides?: Partial<HumanApprovalRequest>, signal?: AbortSignal): Promise<unknown>;
  waitForEvent(predicate: (event: ChiliEvent) => boolean): Promise<ChiliEvent>;
}

async function fixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "chili-approvals-http-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, "workspace");
  await mkdir(cwd);
  let harness: CliHarness | undefined;
  const approvalQueue = new DeferredApprovalQueue({
    events: { publish: (event) => harness!.events.append(event) },
    detachGraceMs: 30,
  });
  harness = await createCliHarness({ cwd, chiliHome: join(dir, "profile"), model: "fake", quiet: true, mcpConnectMode: "manual",
    staleTurnRecoveryIntervalMs: false, approvalQueue });
  cleanup.push(() => harness!.close());
  const server = startRuntimeHttpServer({
    service: harness.service, store: harness.events, approvals: harness.approvals, agents: harness.agents,
    hostname: "127.0.0.1", port: 0, approvalPresenceHeartbeatMs: 20,
  });
  cleanup.push(() => server.close());
  const client = new HttpRuntimeClient({ baseUrl: server.url });
  const { sessionId: root } = await client.createSession();
  const events: ChiliEvent[] = [];
  const stream = new AbortController();
  cleanup.push(() => stream.abort());
  void (async () => {
    try { for await (const event of client.streamEvents({ signal: stream.signal, fromStart: true })) events.push(event); }
    catch { /* closed */ }
  })();
  let counter = 0;
  return {
    harness: harness!, client, root, events,
    async attach() {
      const abort = new AbortController();
      cleanup.push(() => abort.abort());
      let attached = false;
      void client.attachApprovalClient({ interactive: true, rootSessionId: root, kind: "test", signal: abort.signal, onAttached: () => { attached = true; } });
      for (let attempt = 0; attempt < 400 && !attached; attempt++) await Bun.sleep(5);
      if (!attached) throw new Error("presence did not attach");
      return abort;
    },
    gate(overrides = {}, signal = new AbortController().signal) {
      counter += 1;
      return harness!.approvals.request({
        approvalId: `approval_http_${counter}`, rootSessionId: root, rootTurnId: "turn_http" as TurnId, actorSessionId: root,
        callId: `call_http_${counter}` as ToolCallId, toolName: "bash", action: `curl -sf http://localhost:300${counter}/`, cwd,
        background: false, justification: "local integration server", grants: [{ kind: "loopback", label: `connect localhost:300${counter}/tcp` }],
        options: ["allow_once", "allow_session", "deny", "deny_with_feedback"], planDigest: `plan_${counter}`, ...overrides,
      }, signal).then((value) => value, (error: unknown) => error);
    },
    async waitForEvent(predicate) {
      for (let attempt = 0; attempt < 1_000; attempt++) {
        const found = events.find(predicate);
        if (found) return found;
        await Bun.sleep(5);
      }
      throw new Error(`event never arrived; saw ${events.map((event) => event.type).join(", ")}`);
    },
  };
}

test("without an attached client the request-approval broker answers unavailable and writes nothing", async () => {
  const f = await fixture();
  expect(await f.gate()).toEqual({ status: "unavailable", reason: "需要人工审批，当前没有可交互的客户端" });
  expect(await f.harness.events.events({ type: "approval.requested" })).toEqual([]);
});

for (const [action, feedback] of [
  ["allow_once", undefined], ["allow_session", undefined], ["deny", undefined], ["deny_with_feedback", "改用 fixture 端口 4000"],
] as const) {
  test(`${action} resolves over HTTP after the card arrives on the SDK event stream`, async () => {
    const f = await fixture();
    await f.attach();
    const outcome = f.gate();
    const requested = await f.waitForEvent((event) => event.type === "approval.requested");
    expect(requested.payload).toMatchObject({ revision: 1, card: { rootSessionId: f.root, action: "curl -sf http://localhost:3001/", options: expect.any(Array) } });
    const [pending] = await f.client.listPendingApprovals({ sessionId: f.root });
    expect(pending).toMatchObject({ id: "approval_http_1", revision: 1, rootSessionId: f.root, card: { grants: [{ kind: "loopback" }] } });

    const result = await f.client.resolveApproval({ rootSessionId: f.root, approvalId: pending!.id, revision: pending!.revision!, action: action as ApprovalDecisionAction,
      ...(feedback ? { feedback } : {}) });
    expect(result).toMatchObject({ status: "resolved", decision: action, revision: 2, ...(feedback ? { feedback } : {}) });
    expect(await outcome).toEqual({ status: "decided", decision: { action, ...(feedback ? { feedback } : {}) } });
    expect((await f.waitForEvent((event) => event.type === "approval.resolved")).payload).toMatchObject({ decision: action, revision: 1 });
    expect(await f.client.listPendingApprovals({ sessionId: f.root })).toEqual([]);
  });
}

test("double clicks, racing clients and replayed SSE submissions consume one decision", async () => {
  const f = await fixture();
  await f.attach();
  let settled = 0;
  const outcome = f.gate().then((value) => { settled += 1; return value; });
  const requested = await f.waitForEvent((event) => event.type === "approval.requested");
  const approvalId = (requested.payload as { approvalId: string }).approvalId;
  const click = (action: ApprovalDecisionAction, idempotencyKey: string) => f.client
    .resolveApproval({ rootSessionId: f.root, approvalId, revision: 1, action, idempotencyKey })
    .then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

  const results = await Promise.all([click("allow_once", "tui-1"), click("allow_once", "tui-1"), click("deny", "desktop-1")]);
  const successes = results.filter((result) => result.ok);
  const failures = results.filter((result) => !result.ok);
  expect(successes.map((result) => result.ok && result.value.decision)).toEqual(["allow_once", "allow_once"]);
  expect(successes.map((result) => result.ok && result.value.status).sort()).toEqual(["replayed", "resolved"]);
  expect(failures).toHaveLength(1);
  expect((failures[0] as { error: unknown }).error).toBeInstanceOf(RuntimeHttpError);
  expect((failures[0] as { error: RuntimeHttpError }).error.status).toBe(409);
  expect(await outcome).toEqual({ status: "decided", decision: { action: "allow_once" } });

  // A client replaying the stream re-submits: same key is idempotent, a fresh key is refused.
  expect(await click("allow_once", "tui-1")).toMatchObject({ ok: true, value: { status: "replayed", revision: 2 } });
  expect(await click("allow_once", "replayed-sse")).toMatchObject({ ok: false, error: { status: 409 } });
  expect(await f.harness.events.events({ type: "approval.resolved" })).toHaveLength(1);
  expect(settled).toBe(1);
});

test("buttons outside the card, stale revisions and sub-agent sessions are refused over HTTP", async () => {
  const f = await fixture();
  await f.attach();
  const outcome = f.gate({ options: ["allow_once", "deny"] });
  await f.waitForEvent((event) => event.type === "approval.requested");
  const attempt = (input: Partial<Parameters<HttpRuntimeClient["resolveApproval"]>[0]>) => f.client
    .resolveApproval({ rootSessionId: f.root, approvalId: "approval_http_1", revision: 1, action: "allow_once", ...input })
    .then(() => 200, (error: RuntimeHttpError) => error.status);
  expect(await attempt({ action: "allow_session" })).toBe(400);
  expect(await attempt({ action: "deny_with_feedback", feedback: "x" })).toBe(400);
  expect(await attempt({ revision: 2 })).toBe(409);
  expect(await attempt({ approvalId: "approval_missing" })).toBe(404);
  const other = await f.client.createSession();
  expect(await attempt({ rootSessionId: other.sessionId })).toBe(403);
  expect(await attempt({})).toBe(200);
  expect(await outcome).toMatchObject({ status: "decided" });
});

test("cancellation closes the pending card and SDK clients see the closure", async () => {
  const f = await fixture();
  await f.attach();
  const cancel = new AbortController();
  const outcome = f.gate({}, cancel.signal);
  await f.waitForEvent((event) => event.type === "approval.requested");
  cancel.abort(new Error("turn interrupted"));
  expect(await outcome).toMatchObject({ message: "turn interrupted" });
  expect((await f.waitForEvent((event) => event.type === "approval.resolved")).payload).toMatchObject({ closure: "cancelled", decision: "deny" });
  expect(await f.client.resolveApproval({ rootSessionId: f.root, approvalId: "approval_http_1", revision: 1, action: "allow_once" })
    .catch((error: RuntimeHttpError) => error.status)).toBe(409);
});

test("when the last SDK client disconnects, pending cards close as unavailable after the grace period", async () => {
  const f = await fixture();
  const presence = await f.attach();
  const outcome = f.gate();
  await f.waitForEvent((event) => event.type === "approval.requested");
  presence.abort();
  expect(await outcome).toEqual({ status: "unavailable", reason: "需要人工审批，当前没有可交互的客户端" });
  expect((await f.waitForEvent((event) => event.type === "approval.resolved")).payload).toMatchObject({ closure: "unavailable" });
});
