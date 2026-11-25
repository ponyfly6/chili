import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRouter } from "@chili/core";
import type { SessionId } from "@chili/protocol";
import { createChiliHost } from "./host.js";
import { fakeSandboxBackend } from "./permission-testing.js";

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
