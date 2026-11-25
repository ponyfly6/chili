import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
