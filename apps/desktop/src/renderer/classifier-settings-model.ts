/**
 * Risk classifier settings for auto-review (design §9.4). The classifier runs
 * in shadow mode when enabled; the fast path stays off until the person has
 * looked at the shadow report.
 */

export const CLASSIFIER_ENABLED_HINT = "仅在帮我批准档生效。开启后为影子模式：分类器与完整审批同时判断，以完整审批的结果为准，只记录比较数据。";
export const CLASSIFIER_FAST_PATH_HINT = "开启后符合条件的低风险调用可免去完整审批；请先查看影子报告";
export const CLASSIFIER_THRESHOLD_HINT = "分类器给出的低风险概率达到阈值才算低风险，低于阈值一律交给完整审批。";
export const CLASSIFIER_REPORT_HINT = "影子报告对比分类器与完整审批：合格调用数、两边都有结果的覆盖率、误放候选（分类器判低风险但完整审批拒绝）、两边延迟的 p50/p95 和每千次调用成本。";

/** Shell-quoted for POSIX shells; the store lives in the project's `.chili` directory. */
export function classifierReportCommand(workspace: string): string {
  const database = `${workspace.replace(/\/+$/u, "")}/.chili/chili.sqlite`;
  return `bun run scripts/classifier-report.ts ${shellQuote(database)}`;
}

export function formatClassifierThreshold(threshold: number): string {
  return Number.isFinite(threshold) ? threshold.toFixed(2) : "—";
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./-]+$/u.test(value) ? value : `'${value.replace(/'/gu, `'\\''`)}'`;
}
