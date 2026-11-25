import { expect, test } from "bun:test";
import type { Message, SessionId, ToolCallId, TurnId } from "@chili/protocol";
import { ClassifierEvidence } from "./classifier/index.js";
import { buildToolReviewContext } from "./review-context.js";

const secret = "sk-live-history-secret-0001";

test("review evidence from session history masks env override values of earlier tool calls", async () => {
  const sessionId = "session_root" as SessionId;
  const history: Message[] = [{ id: "m1" as never, sessionId, role: "assistant", createdAt: 1 as never, parts: [{
    id: "p1" as never, messageId: "m1" as never, sessionId, type: "tool_call", callId: "c1" as ToolCallId, toolName: "bash", status: "completed",
    input: { command: "deploy", env: { DEPLOY_TOKEN: secret, REGION: "eu" } },
  } as never] }];
  const store = {
    async sessions() { return [{ id: sessionId, status: "active" }]; },
    async messages() { return history; },
    async events() { return []; },
  };
  const context = await buildToolReviewContext(store as never, { sessionId, turnId: "t" as TurnId, callId: "c2" as ToolCallId,
    toolName: "bash", toolDescription: "bash", risk: "execute", input: { command: "x" }, cwd: "/repo" });
  const evidence = JSON.stringify(context.evidence);
  expect(evidence).not.toContain(secret);
  expect(evidence).toContain("[redacted]");
  expect(evidence).toContain('"REGION":"eu"');
});

test("classifier evidence and its prepared action mask env override values", () => {
  const journal = new ClassifierEvidence("root", "policy");
  journal.append([{ seq: 1, messageId: "h", partId: "p", source: "human_user", content: "deploy it" },
    { seq: 2, source: "assistant", content: { tool_call: { name: "bash", input: { command: "deploy", env: { API_KEY: secret } } } } }]);
  const prepared = journal.prepare({ toolName: "bash", parameters: { command: "deploy", env: { SESSION_COOKIE: secret, MODE: "ci" } }, permissionDelta: {} }, { complete: true });
  expect(prepared.ready).toBe(true);
  const text = JSON.stringify(prepared);
  expect(text).not.toContain(secret);
  expect(text).toContain("MODE");
});
