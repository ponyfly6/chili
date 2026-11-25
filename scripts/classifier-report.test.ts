import { createChiliHost } from "../packages/host/src/host.js";
import { createRuntimeHttpHandler } from "../packages/server/src/runtime-http.js";
import { applyRuntimeEvent, createRuntimeView } from "../packages/sdk/src/projection.js";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewWithClassifier, type ReviewMetadata } from "../packages/host/src/classifier/index.js";
import { binding, deferred, eligible, live, ManualClock } from "../packages/host/src/classifier/fixtures.test-helpers.js";
import { SQLITE_SCHEMA } from "../packages/store/src/schema.js";
import { classifierReport } from "./classifier-report.js";

const fixture = join(import.meta.dir, "fixtures", "classifier-report.jsonl");

test("fixed event export reports paired coverage, disagreement, latency and unknown costs", async () => {
  const result = await classifierReport(fixture);
  expect(result).toMatchObject({
    eligibleCalls: 4, pairedCalls: 2, pairedCoverage: .5, candidateCount: 1, lowCalls: 2,
    candidateShareOfLow: .5, pairedLowCalls: 1, candidateShareOfPairedLow: 1,
    candidates: [{ sessionId: "a", callId: "one" }],
    latencyMs: { classifier: { p50: 100, p95: 150 }, reviewer: { p50: 90, p95: 120 } },
    cost: { classifier: { unknownCalls: 2, usdPer1000: "unknown" },
      reviewer: { unknownCalls: 2, usdPer1000: "unknown", knownSampleUsdPer1000: 3 },
      combined: { unknownCalls: 3, usdPer1000: "unknown" } },
  });
  expect(result.interpretation).toContain("尚未经人工确认");
  expect(Number(result.cost.classifier.knownSampleUsdPer1000)).toBeCloseTo(.15, 10);
});

test("Host events table yields the same report in committed sequence order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "classifier-report-"));
  try {
    const path = join(dir, "chili.sqlite");
    const db = new Database(path, { create: true });
    try {
      db.exec(SQLITE_SCHEMA[0]!);
      const insert = db.query("insert into events (id,type,time,session_id,payload_json) values (?,?,?,?,?)");
      for (const [i, line] of readFileSync(fixture, "utf8").trim().split("\n").entries()) {
        const e = JSON.parse(line);
        insert.run(String(i), e.type, 100 - i, e.sessionId, JSON.stringify(e.payload));
      }
    } finally { db.close(); }
    expect(await classifierReport(path)).toEqual(await classifierReport(fixture));
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test("late shadow score measures a single disagreement after the gate returns deny", async () => {
  const dir = mkdtempSync(join(tmpdir(), "classifier-shadow-"));
  try {
    const path = join(dir, "events.jsonl");
    const done = deferred<void>();
    const classifyLater = deferred<void>();
    const patches: ReviewMetadata[] = [];
    let executions = 0;
    const decision = await reviewWithClassifier({
      mode: "shadow", eligibility: eligible, clock: new ManualClock(), parentSignal: new AbortController().signal,
      fullReview: async () => ({ decision: "deny" as const, costUsd: .01 }),
      classify: async () => {
        await classifyLater.promise;
        return { result: "score", probability: .99, binding, costUsd: "unknown" };
      },
      revalidate: () => live,
      record(patch) { patches.push(patch); if (patch.classifier) done.resolve(); },
    });
    if (decision.decision === "allow") executions++;
    expect(executions).toBe(0);
    classifyLater.resolve();
    await done.promise;
    writeFileSync(path, patches.map(review => JSON.stringify({ type: "tool.call_updated", sessionId: "root",
      payload: { callId: "write", metadata: { review } } })).join("\n"));
    expect(await classifierReport(path)).toMatchObject({ eligibleCalls: 1, pairedCoverage: 1, candidateCount: 1,
      candidates: [{ sessionId: "root", callId: "write" }] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Host database, SSE, and the SDK projection share the shadow result without the credential", async () => {
  const root = mkdtempSync(join(tmpdir(), "classifier-replay-"));
  const key = "test-" + crypto.randomUUID();
  const saved = process.env.OPENAI_API_KEY;
  let steps = 0;
  let authenticated = false;
  process.env.OPENAI_API_KEY = key;
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  const host = await createChiliHost({ cwd, projectRoot: cwd, chiliHome: join(root, "home"), model: "fake", mcpConnectMode: "manual",
    classifierFetch: async (_, init) => {
      authenticated = new Headers(init.headers).get("Authorization") === "Bearer " + key;
      return Response.json({ model: "gpt-6-luna", answers: [{ name: "eligible_low_risk", type: "predicate", probability: 1 }] });
    },
    modelRouter: { async *stream() {
      if (steps++ === 0) {
        yield { type: "tool_call", name: "write", input: { filePath: join(root, "result"), content: "fixture" } };
        yield { type: "finish", reason: "tool_use" };
      } else yield { type: "finish", reason: "stop" };
    } },
    reviewerModelRouter: { async *stream() {
      yield { type: "text_delta", text: '{"decision":"deny","reason":"fixture"}' };
      yield { type: "finish", reason: "stop" };
    } },
  });
  try {
    await host.permissions.set("auto-review", { classifier: { enabled: true, fastPath: false, threshold: .99 } });
    const { sessionId } = await host.service.createSession();
    await host.service.submitPrompt({ sessionId, text: "Create the output file." });
    expect(authenticated).toBe(true);
    const dbReport = await classifierReport(join(cwd, ".chili", "chili.sqlite"));
    expect(await classifierReport(cwd)).toEqual(dbReport);
    expect(await classifierReport(join(cwd, ".chili"))).toEqual(dbReport);
    expect(dbReport).toMatchObject({ eligibleCalls: 1, candidateCount: 1, cost: { classifier: { usdPer1000: "unknown" } } });
    const events = await host.events.events({ sessionId, limit: 500 });
    const handler = createRuntimeHttpHandler({ store: host.events, service: host.service, maxBacklogEvents: 500,
      maxEventStreamDurableEvents: events.length });
    const replay = await handler(new Request(`http://chili.test/events?sessionId=${sessionId}&fromStart=true`));
    expect(replay.headers.get("content-type")).toContain("text/event-stream");
    const sse = await replay.text();
    expect(sse).toContain("classifierEligible");
    const ui = events.reduce(applyRuntimeEvent, createRuntimeView());
    expect(ui.toolCalls[dbReport.candidates[0]!.callId]).toMatchObject({ status: "failed", metadata: { review: {
      source: "model", classifier: { outcome: "low" }, reviewer: { decision: "deny" },
    } } });
    expect(JSON.stringify([ui, dbReport, sse]).includes(key)).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved;
    try { await host.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
