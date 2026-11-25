import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChiliHost, type ChiliHost } from "@chili/host";
import type { SessionId } from "@chili/protocol";
import { HttpRuntimeClient, type RuntimePendingApprovalRequest } from "@chili/sdk";
import { startRuntimeHttpServer, type RuntimeHttpServer } from "@chili/server";
import { DesktopControlService } from "./control-service.js";

/**
 * A1 through the desktop control service against a real Host (design §6.1,
 * §11): request-approval cards wait for the desktop, 仅本次 runs the exact
 * escalated write once, 拒绝并说明怎么改 runs nothing and feeds the
 * explanation back, and repeated or competing clicks resolve at most once.
 * Restricted Bash needs a sandbox backend, so this runs where Seatbelt does.
 */
const supported = process.platform === "darwin";

let root = "";
let workspace = "";
let outside = "";
let host: ChiliHost | undefined;
let server: RuntimeHttpServer | undefined;
let client: HttpRuntimeClient;
let service: DesktopControlService;

beforeAll(async () => {
  if (!supported) return;
  root = await realpath(await mkdtemp(join(tmpdir(), "chili-desktop-approvals-")));
  workspace = join(root, "workspace");
  outside = join(root, "outside");
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  // CHILI_HOME is the per-run temporary home from the test preload.
  host = await createChiliHost({ cwd: workspace, permissionProfile: "request-approval", model: "fake",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false });
  server = startRuntimeHttpServer({ service: host.service, store: host.events, agents: host.agents,
    approvals: host.approvals, permissions: host.permissions, hostname: "127.0.0.1", port: 0 });
  client = new HttpRuntimeClient({ baseUrl: server.url });
  const sidecar = {
    state: () => ({ sidecar: { phase: "healthy" as const, attempt: 0 }, workspace, queuedBySession: {} }),
    getClient: () => client,
    getClientContext: () => ({ client, generation: 1 }),
    currentGeneration: () => 1,
    currentWorkspace: () => workspace,
    setQueuedCount: () => undefined,
  };
  service = new DesktopControlService({ sidecar: sidecar as never, selectWorkspace: async () => undefined,
    persistWorkspace: async () => undefined, emitQueue: () => undefined, onError: () => undefined });
});

afterAll(async () => {
  if (!supported) return;
  service?.beginShutdown();
  await server?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
});

const fixture = (path: string, content: string) => `desktop approval write fixture: ${JSON.stringify({ path, content })}`;

async function nextCard(sessionId: string, seen: Set<string>): Promise<RuntimePendingApprovalRequest> {
  for (let attempt = 0; attempt < 600; attempt++) {
    const pending = await client.listPendingApprovals({ sessionId: sessionId as SessionId });
    const card = pending.find((row) => row.card && row.revision !== undefined && !seen.has(row.id));
    if (card) { seen.add(card.id); return card; }
    await Bun.sleep(20);
  }
  throw new Error("No approval card appeared");
}

test.skipIf(!supported)("仅本次 runs the escalated write once; 拒绝并说明怎么改 runs nothing and becomes the next input", async () => {
  const seen = new Set<string>();
  const approved = join(outside, "approved.txt");
  const created = await service.invoke({ type: "sessions.create", title: "Approval flow", permissionProfile: "request-approval", prompt: fixture(approved, "approved") });
  expect(created.status).toBe("started");
  const sessionId = created.sessionId;

  const first = await nextCard(sessionId, seen);
  expect(first.card).toMatchObject({ rootSessionId: sessionId, actorSessionId: sessionId, toolName: "bash", background: false,
    justification: "Approval fixture: write one file outside the workspace" });
  expect(first.card?.action).toContain(approved);
  expect(first.card?.grants).toEqual([{ kind: "write", label: `允许写入文件 ${approved}` }]);
  expect([...first.card!.options].sort()).toEqual(["allow_once", "allow_session", "deny", "deny_with_feedback"]);
  await expect(stat(approved)).rejects.toThrow();

  // A double click and a competing client: the first decision wins, once.
  const decision = { type: "approval.resolve" as const, rootSessionId: sessionId, approvalId: first.id, revision: first.revision!, action: "allow_once" as const, idempotencyKey: `desktop_${first.revision}_allow_once_${first.id}` };
  const [once, again] = await Promise.all([service.invoke(decision), service.invoke(decision)]);
  expect([once.status, again.status].sort()).toEqual(["replayed", "resolved"]);
  expect(await service.invoke({ ...decision, action: "deny", idempotencyKey: "other_client_deny" })).toMatchObject({ status: "conflict" });

  await host!.service.waitForIdle();
  expect(await readFile(approved, "utf8")).toBe("approved");

  const denied = join(outside, "denied.txt");
  expect(await service.invoke({ type: "session.send", sessionId, text: fixture(denied, "denied"), mode: "followup" })).toMatchObject({ status: "accepted" });
  const second = await nextCard(sessionId, seen);
  expect(second.card?.action).toContain(denied);
  expect(await service.invoke({ type: "approval.resolve", rootSessionId: sessionId, approvalId: second.id, revision: second.revision!,
    action: "deny_with_feedback", feedback: "只写工作区里的文件", idempotencyKey: "desktop_feedback" })).toEqual({ status: "resolved", decision: "deny_with_feedback" });

  for (let attempt = 0; attempt < 600; attempt++) {
    await host!.service.waitForIdle();
    const messages = await host!.store.messages(sessionId as SessionId);
    const texts = messages.flatMap((message) => message.parts.flatMap((part) => part.type === "text" ? [part.text] : []));
    if (texts.includes("Echo: 只写工作区里的文件")) break;
    await Bun.sleep(20);
  }
  const messages = await host!.store.messages(sessionId as SessionId);
  const texts = messages.flatMap((message) => message.parts.flatMap((part) => part.type === "text" ? [part.text] : []));
  expect(texts).toContain("只写工作区里的文件");
  expect(texts).toContain("Echo: 只写工作区里的文件");
  await expect(stat(denied)).rejects.toThrow();
}, 60_000);
