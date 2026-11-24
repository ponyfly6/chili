import { expect, test } from "bun:test";
import { aggregateSessionUsage } from "./session-usage.js";

test("inclusive and exclusive provider inputs produce the same cache and prompt totals", () => {
  for (const inputTokens of [10, 70, 75]) {
    const usage = { inputTokens, cacheReadInputTokens: 60, cacheCreationInputTokens: 5, outputTokens: 25, totalTokens: 100 };
    expect(aggregateSessionUsage([{ workId: "task", usage, contextWindowTokens: 1000 }])).toEqual({
      turns: 1, steps: 1, tokens: { input: 10, cacheRead: 60, cacheWrite: 5, output: 25, total: 100 },
      cacheHitRate: 0.8, context: { usedTokens: 75, windowTokens: 1000 },
    });
  }
});

test("throughput weights timed output by decode duration and TTFT includes zero-latency steps", () => {
  const stats = aggregateSessionUsage([
    { workId: "a", timing: { requestStartedAt: 0, firstTokenAt: 100, streamEndedAt: 300 }, usage: { outputTokens: 28 } },
    { workId: "a", timing: { requestStartedAt: 500, firstTokenAt: 500, streamEndedAt: 1300 }, usage: { outputTokens: 100 } },
    { workId: "b", usage: { outputTokens: 9000 } },
    { workId: "b", timing: { requestStartedAt: 2000, streamEndedAt: 2080 } },
    { workId: "b", timing: { requestStartedAt: 2100, firstTokenAt: 2150, streamEndedAt: 2150 }, usage: { outputTokens: 18 } },
  ], 27);
  expect(stats).toEqual({ turns: 2, steps: 5, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 9146, total: 9146 },
    modelTimeMs: 1230, averageFirstTokenMs: 50, outputTokensPerSecond: 146, toolTimeMs: 27 });
});

test("missing timing and a latest step without prompt data leave optional fields absent", () => {
  expect(aggregateSessionUsage([
    { workId: "a", usage: { inputTokens: 2 }, contextWindowTokens: 100 },
    { workId: "a", contextWindowTokens: 200 },
  ])).toEqual({ turns: 1, steps: 2, tokens: { input: 2, cacheRead: 0, cacheWrite: 0, output: 0, total: 2 }, cacheHitRate: 0 });
  expect(aggregateSessionUsage([])).toEqual({ turns: 0, steps: 0, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } });
});
