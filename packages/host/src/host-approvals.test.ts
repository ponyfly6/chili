import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import type { SessionId, ToolCallId, TurnId } from "@chili/protocol";
import { SqliteEventStore } from "@chili/store";
import { HumanApprovalClosedError, type HumanApprovalRequest, type PendingHumanApproval } from "@chili/tools";
import { createChiliHost, type ChiliHost } from "./host.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), "chili-host-approvals-")); dirs.push(dir);
  const cwd = join(dir, "workspace"); await mkdir(cwd);
  return { cwd, chiliHome: join(dir, "profile"), model: "fake", mcpConnectMode: "manual" as const, staleTurnRecoveryIntervalMs: false as const };
}

function gateRequest(sessionId: SessionId, approvalId = "approval_host"): HumanApprovalRequest {
  return {
    approvalId,
    rootSessionId: sessionId,
    rootTurnId: "turn_host" as TurnId,
    actorSessionId: sessionId,
    callId: `call_${approvalId}` as ToolCallId,
    toolName: "bash",
    action: "nc -z localhost 3000",
    cwd: "/repo",
    background: true,
    grants: [{ kind: "loopback", label: "connect localhost:3000/tcp" }],
    options: ["allow_once", "allow_session", "deny", "deny_with_feedback"],
    planDigest: "plan_host",
  };
}

async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
}

test("the host broker persists a decision in the issuing session and exposes it to clients", async () => {
  const host = await createChiliHost(await workspace());
  try {
    const { sessionId } = await host.service.createSession();
    const seen: PendingHumanApproval[] = [];
    const client = host.approvals.attachClient({ interactive: true, rootSessionId: sessionId, kind: "test", onRequest: (approval) => seen.push(approval) });
    const outcome = host.approvals.request(gateRequest(sessionId), new AbortController().signal);
    const card = await waitFor(() => seen[0], "card");
    expect((await host.events.pendingApprovals(sessionId)).map((row) => [row.id, row.revision, row.card?.background])).toEqual([["approval_host", 1, true]]);

    expect(await host.approvals.resolve({ rootSessionId: sessionId, approvalId: card.approvalId, revision: card.revision,
      action: "deny_with_feedback", feedback: "start the server with bun run dev first" })).toMatchObject({ status: "resolved" });
    expect(await outcome).toEqual({ status: "decided", decision: { action: "deny_with_feedback", feedback: "start the server with bun run dev first" } });
    expect(await host.events.pendingApprovals(sessionId)).toEqual([]);
    expect((await host.events.events({ sessionId, type: "approval.resolved" })).map((event) => event.payload))
      .toEqual([expect.objectContaining({ decision: "deny_with_feedback", feedback: "start the server with bun run dev first", revision: 1 })]);
    client.detach();
    // With nobody attached, the request-approval mode refuses instead of defaulting to allow.
    expect(await host.approvals.request(gateRequest(sessionId, "approval_unattended"), new AbortController().signal))
      .toMatchObject({ status: "unavailable" });
  } finally { await host.close(); }
});

test("archiving the conversation closes its pending approvals", async () => {
  const host = await createChiliHost(await workspace());
  try {
    const { sessionId } = await host.service.createSession();
    host.approvals.attachClient({ interactive: true, rootSessionId: sessionId, kind: "test" });
    const outcome = host.approvals.request(gateRequest(sessionId), new AbortController().signal)
      .then(() => undefined, (error: unknown) => error);
    await waitFor(() => host.approvals.list()[0], "pending");
    await host.service.archiveSession(sessionId);
    expect(await outcome).toMatchObject({ closure: "session_closed" });
    expect((await host.events.events({ sessionId, type: "approval.resolved" })).map((event) => event.payload))
      .toEqual([expect.objectContaining({ closure: "session_closed", decision: "deny" })]);
  } finally { await host.close(); }
});

test("closing the host closes pending approvals durably before the store closes", async () => {
  const options = await workspace();
  const host = await createChiliHost(options);
  const { sessionId } = await host.service.createSession();
  host.approvals.attachClient({ interactive: true, rootSessionId: sessionId, kind: "test" });
  const outcome = host.approvals.request(gateRequest(sessionId), new AbortController().signal)
    .then(() => undefined, (error: unknown) => error);
  await waitFor(() => host.approvals.list()[0], "pending");
  await host.close();
  expect(await outcome).toBeInstanceOf(HumanApprovalClosedError);
  const store = new SqliteEventStore(join(options.cwd, ".chili", "chili.sqlite"));
  try {
    expect(await store.approval("approval_host")).toMatchObject({ status: "resolved", closure: "host_closed" });
  } finally { store.close(); }
});

test("a hard-killed host leaves no decidable approval behind after the session is reopened", async () => {
  if (process.platform === "win32") return;
  const options = await workspace();
  const child = Bun.spawn([process.execPath, new URL("./fixtures/approval-crash.ts", import.meta.url).pathname, options.cwd, options.chiliHome], {
    cwd: options.cwd, stdout: "ignore", stderr: "pipe",
  });
  let replacement: ChiliHost | undefined;
  try {
    const sessionId = await waitForFile(join(options.cwd, "approval-pending")) as SessionId;
    child.kill("SIGKILL"); await child.exited;
    replacement = await createChiliHost(options);
    expect((await replacement.events.pendingApprovals(sessionId)).map((row) => row.id)).toEqual(["approval_crash"]);
    await replacement.service.acquireSession(sessionId);
    expect(await replacement.events.pendingApprovals(sessionId)).toEqual([]);
    expect(await replacement.events.approval("approval_crash")).toMatchObject({ status: "resolved", decision: "deny", closure: "interrupted" });
    // The replacement host has no waiter for it and cannot be talked into resolving it.
    expect(await replacement.approvals.resolve({ rootSessionId: sessionId, approvalId: "approval_crash", revision: 1, action: "allow_once" }))
      .toMatchObject({ status: "not_found" });
  } finally {
    child.kill("SIGKILL"); await child.exited;
    await replacement?.close();
  }
}, 20_000);

async function waitForFile(path: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { return await readFile(path, "utf8"); } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await Bun.sleep(20);
  }
}
