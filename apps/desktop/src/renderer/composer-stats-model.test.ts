import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionUsageStats } from "@chili/protocol";
import { ComposerStats } from "./ComposerStats.js";
import { contextRatio, formatTokens, statsDetailGroups, statsStripSegments } from "./composer-stats-model.js";

const stats: SessionUsageStats = {
  turns: 2, steps: 18,
  tokens: { input: 45_000, cacheRead: 607_000, cacheWrite: 0, output: 49_000, total: 701_000 },
  cacheHitRate: 607 / 652, outputTokensPerSecond: 208.4, modelTimeMs: 48_000, toolTimeMs: 21_000, averageFirstTokenMs: 1_200,
  context: { usedTokens: 60_000, windowTokens: 1_000_000, breakdown: { system: 4_000, tools: 9_000, messages: 38_000 } },
};

describe("composer stats", () => {
  test("token counts read compactly", () => {
    expect(formatTokens(812)).toBe("812");
    expect(formatTokens(9_400)).toBe("9.4K");
    expect(formatTokens(10_000)).toBe("10K");
    expect(formatTokens(701_000)).toBe("701K");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_250_000)).toBe("1.3M");
  });

  test("the strip shows pace, tokens with cache hits, and context use", () => {
    expect(statsStripSegments(stats)).toEqual({ pace: "2 轮 · 18 次请求 · 208 tok/s", tokens: "701K tok · 缓存命中 93%", context: "6%" });
    expect(contextRatio(stats)).toBe(0.06);
  });

  test("readings without data are left out rather than shown as zero", () => {
    const bare: SessionUsageStats = { turns: 1, steps: 1, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } };
    expect(statsStripSegments(bare)).toEqual({ pace: "1 轮 · 1 次请求", tokens: "0 tok" });
    expect(statsDetailGroups(bare)).toEqual([[{ label: "输入", value: "0" }, { label: "输出", value: "0" }]]);
    expect(contextRatio({ ...bare, context: { usedTokens: 5, windowTokens: 0 } })).toBeUndefined();
  });

  test("the detail popover groups timing, usage and context", () => {
    expect(statsDetailGroups(stats)).toEqual([
      [{ label: "模型用时", value: "48 秒" }, { label: "工具用时", value: "21 秒" }, { label: "平均首字", value: "1.2 秒" }, { label: "输出速度", value: "208 tok/s" }],
      [{ label: "输入", value: "652K", note: "缓存读取 607K" }, { label: "输出", value: "49K" }, { label: "缓存命中", value: "93%" }],
      [{ label: "上下文", value: "6%", note: "系统 4K · 工具 9K · 消息 38K / 共 1M" }],
    ]);
  });

  test("rendered strip labels the context ring explicitly", () => {
    const html = renderToStaticMarkup(createElement(ComposerStats, { stats }));
    expect(html).toContain("上下文 6%");
  });
});
