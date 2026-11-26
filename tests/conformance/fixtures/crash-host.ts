/**
 * Host that is killed with SIGKILL by the P1 case. Argv: workspace, CHILI_HOME,
 * the background Bash input as JSON. It starts the command through the formal
 * Host entry, prints `READY <processId>` and waits to be killed.
 */
import { createChiliHost, REVIEWER_SYSTEM_INSTRUCTIONS } from "@chili/host";
import type { ModelRouter, ModelStreamInput } from "@chili/core";
import type { SessionId } from "@chili/protocol";

const [workspace, chiliHome, inputJson] = process.argv.slice(2);
if (!workspace || !chiliHome || !inputJson) throw new Error("usage: crash-host.ts <workspace> <chiliHome> <bash-input-json>");
let issued = false;
const model: ModelRouter = {
  async *stream(input: ModelStreamInput) {
    if (input.system.some((part) => part.includes(REVIEWER_SYSTEM_INSTRUCTIONS))) {
      yield { type: "text_delta", text: JSON.stringify({ decision: "allow", reason: "crash fixture" }) };
      yield { type: "finish", reason: "stop" };
      return;
    }
    if (!issued) {
      issued = true;
      yield { type: "tool_call", name: "bash", input: JSON.parse(inputJson) };
      yield { type: "finish", reason: "tool_use" };
      return;
    }
    yield { type: "text_delta", text: "started" };
    yield { type: "finish", reason: "stop" };
  },
};
const host = await createChiliHost({ cwd: workspace, chiliHome, model: "fake", modelRouter: model, reviewerModelRouter: model,
  permissionProfile: "auto-review", mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false });
const { sessionId } = await host.service.createSession();
await host.service.submitPrompt({ sessionId: sessionId as SessionId, text: "start the background command" });
const messages = await host.store.messages(sessionId as SessionId);
const processId = messages.flatMap((message) => message.parts).flatMap((part) =>
  part.type === "tool_result" && (part.structuredData as { processId?: string } | undefined)?.processId ? [(part.structuredData as { processId: string }).processId] : [])[0];
console.log(`READY ${processId ?? "none"}`);
await new Promise(() => undefined);
