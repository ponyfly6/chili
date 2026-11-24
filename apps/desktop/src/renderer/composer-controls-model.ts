import type { ReasoningLevel, RuntimeModelDescriptor, RuntimePermissionProfileId } from "@chili/protocol";
import { modelFromKey } from "./task-console-model.js";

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

export function modelChipLabel(
  models: readonly RuntimeModelDescriptor[],
  key: string,
  reasoning: ReasoningLevel | "",
  fallback = "默认模型",
): string {
  const model = modelFromKey(models, key);
  const name = model?.displayName ?? model?.model ?? (key ? keyModelName(key) : fallback);
  const level = reasoningShortLabel(reasoning);
  return level ? `${name} · ${level}` : name;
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
  return profile === "full-access" ? "完全访问" : "自动审查";
}

export function permissionProfileDescription(profile: RuntimePermissionProfileId): string {
  return profile === "full-access"
    ? "直接执行操作，不再逐项审查。"
    : "执行前由独立模型按审查说明判断。";
}

/** Leaving automated review is the one switch that needs an explicit acknowledgement. */
export function needsFullAccessConfirmation(current: RuntimePermissionProfileId | undefined, next: RuntimePermissionProfileId): boolean {
  return next === "full-access" && current !== "full-access";
}

export const FULL_ACCESS_WARNING = "开启后，Chili 会直接执行所有操作，包括修改和删除文件、运行任意命令、访问网络，不再由独立模型逐项审查。适用于此目录的所有会话。";
