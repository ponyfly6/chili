import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { timestampNow, type AgentPath, type SessionId, type ToolCallId, type TurnId, type UserInputId } from "@chili/protocol";
import { SqliteEventStore, ObservableEventStore } from "@chili/store";
import { createExecutionPlan, EMPTY_PERMISSION_TARGETS } from "@chili/tools";
import { createPlanIdentityResolver } from "../plan-identity.js";
import { HostClassifier } from "./host-classifier.js";
import { ClassifierCredential } from "./credentials.js";
import { revalidateScore } from "./policy.js";

test("a child's score follows the durable lineage, nested call sequence and latest human intent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "classifier-lineage-"));
  const store = new SqliteEventStore(join(dir, "chili.sqlite"));
  const root = "root" as SessionId, child = "child" as SessionId, turnId = "turn" as TurnId;
  const callId = "call" as ToolCallId, inputId = "question" as UserInputId;
  const now = () => ({ id: crypto.randomUUID(), time: timestampNow() });
  try {
    await store.append({ ...now(), sessionId: root, type: "session.created", payload: { sessionId: root, cwd: dir } });
    await store.append({ ...now(), sessionId: child, type: "session.created", payload: { sessionId: child, cwd: dir, agent: {
      parentSessionId: root, path: "/root/worker" as AgentPath, name: "worker", policy: { writeScope: ["result"] },
    } } });
    for (const [sessionId, source, text] of [[root, "local", "Make one file"], [child, "agent:root", "Only write result"]] as const) {
      const access = sessionId === root ? {} : { sessionAccess: "child" as const };
      store.mutateSessionInputs({ kind: "accept", sessionId, submissionId: sessionId, inputId: sessionId, mode: "start",
        text, source, payload: JSON.stringify({ text }) }, access);
      store.mutateSessionInputs({ kind: "claim", sessionId, claimId: sessionId, executionRef: sessionId, leaseDurationMs: 60_000 }, access);
      const promoted = sessionId === root ? { text: "Expanded instructions from the repository", displayText: text } : { text };
      store.mutateSessionInputs({ kind: "promote", sessionId, inputId: sessionId, claimId: sessionId, ...promoted }, access);
    }
    await store.append({ ...now(), type: "user_input.requested", sessionId: child, payload: { callId, inputId,
      questions: [{ id: "path", header: "path", question: "Which file?", options: [] }] } });
    await store.append({ ...now(), type: "user_input.resolved", sessionId: child, payload: { inputId, answers: { path: ["result"] } } });
    let messages: string[] = [];
    const adapter = new HostClassifier(store, new ObservableEventStore(store), new ClassifierCredential("test-" + crypto.randomUUID()), async (_, init) => {
      messages = JSON.parse(String(init.body)).input.map((m: { content: { text: string }[] }) => m.content[0]!.text);
      return Response.json({ model: "gpt-6-luna", answers: [{ name: "eligible_low_risk", type: "predicate", probability: .999 }] });
    });
    const identity = createPlanIdentityResolver(store, { nextCallSeq: id => adapter.nextCallSeq(id) });
    const makePlan = async (actor: SessionId, nested = false) => createExecutionPlan({
      identity: { ...await identity({ sessionId: actor, turnId }), turnId, callId, actorSessionId: actor, attemptId: crypto.randomUUID(),
        ...(nested && { parentCallId: "parent" as ToolCallId }) },
      action: { builtin: true, invocation: nested ? "code" : "direct", toolName: "write", cwd: dir, workspaceRoot: dir, input: { filePath: "result" } },
      authority: { sandbox: "not_applicable", delegation: {} },
    });
    const settings = { profile: "auto-review" as const, revision: 1, reviewInstructions: "fixture" };
    const assessment = { kind: "escalation" as const, reason: "test", requested: EMPTY_PERMISSION_TARGETS, grants: [] };
    const action = await makePlan(child, true);
    const score = await adapter.classify(action, settings, assessment, new AbortController().signal);
    if (score.result !== "score") throw new Error("Missing lineage score: " + JSON.stringify(score));
    const history = messages.slice(1, -1).flatMap(m => JSON.parse(m));
    expect(history.map(e => e.seq)).toEqual(history.map(e => e.seq).sort((a, b) => a - b));
    expect(history.filter(e => e.source === "human_user").map(e => e.content.body)).toEqual(["Make one file"]);
    expect(history.find(e => e.source === "repository")).toMatchObject({
      trust: "untrusted", content: "Expanded instructions from the repository",
      seq: history.find(e => e.source === "human_user").seq,
    });
    expect(history.find(e => e.source === "delegation" && e.partId)).toMatchObject({ content: { body: { source: "agent:root", text: "Only write result" } } });
    expect(history.find(e => e.source === "human_answer")).toMatchObject({ content: { body: {
      questions: [{ question: "Which file?" }], answers: { path: ["result"] },
    } } });
    // The actor, a direct root call and an inner code_mode call all allocate in one sequence.
    await makePlan(root);
    const other = await makePlan(root, true);
    expect(revalidateScore(score.binding, adapter.live(action, settings, assessment))).toBeUndefined();
    expect(revalidateScore(score.binding, adapter.live(other, settings, assessment))).toBe("stale");
    await makePlan(child);
    expect(revalidateScore(score.binding, adapter.live(action, settings, assessment))).toBe("stale");
    const fresh = await makePlan(child);
    const second = await adapter.classify(fresh, settings, assessment, new AbortController().signal);
    if (second.result !== "score") throw new Error("Missing second score");
    expect(messages.slice(1, -1).flatMap(m => JSON.parse(m))).toEqual(history);
    store.mutateSessionInputs({ kind: "accept", sessionId: root, submissionId: "new", inputId: "new", mode: "queue",
      text: "Stop writing", source: "local", payload: '{"text":"Stop writing"}' });
    expect(() => adapter.live(fresh, settings, assessment)).toThrow("Incomplete");
    adapter.forgetSession(root);
    expect(adapter.nextCallSeq(root)).toBeGreaterThan(fresh.identity.callSeq!);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
