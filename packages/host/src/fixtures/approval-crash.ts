// Leaves a human approval pending inside a live run claim, then waits to be SIGKILLed.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolCallId, TurnId } from "@chili/protocol";
import { createChiliHost } from "../host.js";

const cwd = process.argv[2]!;
const host = await createChiliHost({ cwd, chiliHome: process.argv[3]!, model: "fake", mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false });
const session = await host.service.createSession();
host.approvals.attachClient({ interactive: true, rootSessionId: session.sessionId, kind: "fixture" });
await host.service.withSessionOperation(session.sessionId, async () => {
  const outcome = host.approvals.request({
    approvalId: "approval_crash",
    rootSessionId: session.sessionId,
    rootTurnId: "turn_crash" as TurnId,
    actorSessionId: session.sessionId,
    callId: "call_crash" as ToolCallId,
    toolName: "bash",
    action: "curl http://localhost:3000",
    cwd,
    background: false,
    grants: [{ kind: "loopback", label: "connect localhost:3000/tcp" }],
    options: ["allow_once", "deny"],
    planDigest: "plan_crash",
  }, new AbortController().signal);
  while (host.approvals.list().length === 0) await Bun.sleep(5);
  await writeFile(join(cwd, "approval-pending"), session.sessionId);
  await outcome;
});
