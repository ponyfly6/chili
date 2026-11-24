import type { SessionUsageStats } from "@chili/protocol";
import { formatElapsed } from "./conversation-timeline-model.js";

/** 812 · 9.4K · 701K · 1.2M */
export function formatTokens(count: number): string {
  if (count < 1_000) return String(Math.round(count));
  if (count < 1_000_000) return `${trimZero((count / 1_000).toFixed(count < 10_000 ? 1 : 0))}K`;
  return `${trimZero((count / 1_000_000).toFixed(1))}M`;
}

function trimZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

function percent(ratio: number): string {
  return `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%`;
}

function seconds(ms: number): string {
  return ms < 10_000 ? `${trimZero((ms / 1000).toFixed(1))} 秒` : formatElapsed(ms);
}

export function contextRatio(stats: SessionUsageStats): number | undefined {
  const context = stats.context;
  return context && context.windowTokens > 0 ? Math.min(1, context.usedTokens / context.windowTokens) : undefined;
}

/** The three always-visible readings under the composer; a reading without data is left out. */
export function statsStripSegments(stats: SessionUsageStats): { pace: string; tokens: string; context?: string } {
  const speed = stats.outputTokensPerSecond !== undefined ? ` · ${Math.round(stats.outputTokensPerSecond)} tok/s` : "";
  const hit = stats.cacheHitRate !== undefined ? ` · 缓存命中 ${percent(stats.cacheHitRate)}` : "";
  const ratio = contextRatio(stats);
  return {
    // 轮 counts the person's requests; each model request is counted separately from tool steps.
    pace: `${stats.turns} 轮 · ${stats.steps} 次请求${speed}`,
    tokens: `${formatTokens(stats.tokens.total)} tok${hit}`,
    ...(ratio !== undefined ? { context: percent(ratio) } : {}),
  };
}

/** Rows of the detail popover, grouped; missing readings are omitted rather than shown as zero. */
export function statsDetailGroups(stats: SessionUsageStats): Array<Array<{ label: string; value: string; note?: string }>> {
  const timing = [
    stats.modelTimeMs !== undefined ? { label: "模型用时", value: seconds(stats.modelTimeMs) } : undefined,
    stats.toolTimeMs !== undefined ? { label: "工具用时", value: seconds(stats.toolTimeMs) } : undefined,
    stats.averageFirstTokenMs !== undefined ? { label: "平均首字", value: seconds(stats.averageFirstTokenMs) } : undefined,
    stats.outputTokensPerSecond !== undefined ? { label: "输出速度", value: `${Math.round(stats.outputTokensPerSecond)} tok/s` } : undefined,
  ].filter((row) => row !== undefined);
  const { tokens } = stats;
  const cached = tokens.cacheRead + tokens.cacheWrite;
  const usage = [
    { label: "输入", value: formatTokens(tokens.input + tokens.cacheRead + tokens.cacheWrite), ...(cached ? { note: `缓存读取 ${formatTokens(tokens.cacheRead)}` } : {}) },
    { label: "输出", value: formatTokens(tokens.output) },
    ...(stats.cacheHitRate !== undefined ? [{ label: "缓存命中", value: percent(stats.cacheHitRate) }] : []),
  ];
  const ratio = contextRatio(stats);
  const breakdown = stats.context?.breakdown;
  const context = ratio !== undefined ? [{ label: "上下文", value: percent(ratio),
    note: `${breakdown ? `系统 ${formatTokens(breakdown.system)} · 工具 ${formatTokens(breakdown.tools)} · 消息 ${formatTokens(breakdown.messages)} / ` : `${formatTokens(stats.context!.usedTokens)} / `}共 ${formatTokens(stats.context!.windowTokens)}` }] : [];
  return [timing, usage, context].filter((group) => group.length > 0);
}
