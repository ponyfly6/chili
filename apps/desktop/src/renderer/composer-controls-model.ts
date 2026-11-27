import { bashDisabledNoticeText, FULL_ACCESS_CONFIRMATION_TEXT, SESSION_LOOPBACK_CONFIRMATION_TEXT, sessionLoopbackDescription, type ModelSelection, type ReasoningLevel, type RuntimeModelConfig, type RuntimeModelDescriptor, type RuntimePermissionConfig, type RuntimePermissionProfileId, type ServiceTier } from "@chili/protocol";
import { modelFromKey, modelKey } from "./task-console-model.js";

/** The single primary composer button either sends a draft or stops the running turn. */
export function composerSubmitMode(input: { canStop: boolean; hasDraft: boolean }): "send" | "stop" {
  return input.canStop && !input.hasDraft ? "stop" : "send";
}

const REASONING_SHORT_LABELS: Partial<Record<ReasoningLevel, string>> = {
  off: "关闭", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高", ultra: "超高",
};

export function reasoningShortLabel(level: ReasoningLevel | ""): string | undefined {
  return level ? REASONING_SHORT_LABELS[level] ?? level : undefined;
}

/** Connected sources serving the selected model; the current one stays listed even if it lost its connection. */
export function modelConnectionChoices(
  catalog: readonly RuntimeModelDescriptor[],
  key: string,
  fallback?: ModelSelection,
): readonly (RuntimeModelDescriptor | ModelSelection)[] {
  const routes: readonly (RuntimeModelDescriptor | ModelSelection)[] = fallback ? [...catalog, fallback] : catalog;
  const selected = routes.find((route) => modelKey(route) === key);
  return routes.filter((route) => route.model === selected?.model
    && (!("available" in route) || route.available !== false || route === selected));
}

export function connectionLabel(route: RuntimeModelDescriptor | ModelSelection): string {
  return ("connectionLabel" in route ? route.connectionLabel : undefined)
    ?? ("providerDisplayName" in route ? route.providerDisplayName : undefined) ?? route.provider;
}

const SERVICE_TIER_LABELS: Record<ServiceTier, string> = { standard: "标准", fast: "快速" };

export function serviceTierLabel(tier: ServiceTier): string {
  return SERVICE_TIER_LABELS[tier] ?? tier;
}

export function modelChipLabel(
  models: readonly RuntimeModelDescriptor[],
  key: string,
  reasoning: ReasoningLevel | "",
  fallback = "默认模型",
  serviceTier: ServiceTier | "" = "",
): string {
  const model = modelFromKey(models, key);
  const name = model?.displayName ?? model?.model ?? (key ? keyModelName(key) : fallback);
  const level = reasoningShortLabel(reasoning);
  // Standard speed is the quiet default; only the faster tier earns space on the chip.
  return [name, level, serviceTier === "fast" ? serviceTierLabel(serviceTier) : undefined].filter(Boolean).join(" · ");
}

/** Model keys are serialized [provider, model] selections; a local model may be absent from the catalog. */
function keyModelName(key: string): string {
  try {
    const value: unknown = JSON.parse(key);
    if (Array.isArray(value) && typeof value[1] === "string") return value[1];
  } catch { /* Fall through to the raw key. */ }
  return key;
}

export function permissionProfileLabel(profile: RuntimePermissionProfileId): string {
  return { "request-approval": "请求批准", "auto-review": "帮我批准", "full-access": "完全访问" }[profile];
}

export function permissionProfileDescription(profile: RuntimePermissionProfileId): string {
  return profile === "full-access"
    ? "直接执行操作，不再逐项审查。"
    : profile === "request-approval" ? "越界动作由你批准。" : "越界动作由独立模型按审查说明判断。";
}

/** Leaving automated review is the one switch that needs an explicit acknowledgement. */
export function needsFullAccessConfirmation(current: RuntimePermissionProfileId | undefined, next: RuntimePermissionProfileId): boolean {
  return next === "full-access" && current !== "full-access";
}

export const FULL_ACCESS_WARNING = FULL_ACCESS_CONFIRMATION_TEXT;
export const SESSION_LOOPBACK_WARNING = SESSION_LOOPBACK_CONFIRMATION_TEXT;

/**
 * The session loopback switch next to the composer (design §5, N4): only for a
 * saved root conversation in a restricted mode, on a backend that supports it.
 */
export function sessionLoopbackChip(
  config: Pick<RuntimePermissionConfig, "allowSessionLoopback" | "sessionLoopback" | "rootSessionId"> | undefined,
  profile: RuntimePermissionProfileId | undefined,
): { on: boolean; label: string; title: string } | undefined {
  if (!config?.rootSessionId || !config.sessionLoopback || !profile || profile === "full-access") return undefined;
  const on = config.allowSessionLoopback === true;
  const note = `（${sessionLoopbackDescription(config.sessionLoopback)}）`;
  return { on, label: on ? "会话回环：开" : "会话回环", title: on
    ? `本会话的命令可连接本机回环上的服务${note}。点击关闭，并停止依赖它的命令。`
    : `允许本会话的命令连接本机回环上的服务${note}` };
}

/**
 * Restricted modes run Bash only inside a probed OS sandbox (design §8). When
 * the host has none, say so next to the composer and point at full access.
 */
export function bashDisabledNotice(
  config: Pick<RuntimePermissionConfig, "backendCapabilities"> | undefined,
  profile: RuntimePermissionProfileId | undefined,
): string | undefined {
  return bashDisabledNoticeText(config?.backendCapabilities, profile);
}

export interface UnregisteredModelNotice {
  message: string;
  suggestedModel?: ModelSelection;
}

/** Surface the runtime's conservative fallback when a session runs an unlisted model ID. */
export function unregisteredModelNotice(
  config: Pick<RuntimeModelConfig, "modelOrigin" | "modelSelection" | "effectiveLimits" | "suggestedModel"> | undefined,
): UnregisteredModelNotice | undefined {
  if (config?.modelOrigin !== "unregistered" || !config.modelSelection) return undefined;
  const cap = config.effectiveLimits?.requestMaxOutputTokens ?? 4096;
  return {
    message: `当前模型 ${config.modelSelection.model} 未收录在内置目录中，已按保守模式运行（单次输出上限 ${cap} tokens，仅支持文字）。`,
    ...(config.suggestedModel ? { suggestedModel: config.suggestedModel } : {}),
  };
}
