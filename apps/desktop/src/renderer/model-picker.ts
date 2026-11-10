import type { RuntimeModelDescriptor } from "@chili/protocol";
import { modelKey } from "./task-console-model.js";

export interface ModelPickerOption {
  key: string;
  label: string;
  detail: string;
  available: boolean;
  searchText: string;
  group: string;
  groupLabel: string;
}

export interface ModelPickerGroup {
  key: string;
  label: string;
  options: ModelPickerOption[];
}

export function modelPickerOptions(
  models: readonly RuntimeModelDescriptor[],
  fallback?: { key: string; label: string },
  defaultLabel?: string,
): ModelPickerOption[] {
  const options = models.map((model) => ({
    key: modelKey(model),
    label: model.displayName ?? model.model,
    detail: model.connectionLabel || model.providerDisplayName || model.provider,
    available: model.available !== false,
    searchText: [model.model, model.displayName, model.provider, model.providerDisplayName, model.connectionLabel].filter(Boolean).join(" ").toLocaleLowerCase(),
    group: model.provider,
    groupLabel: model.providerDisplayName ?? model.provider,
  }));
  if (fallback && !options.some((option) => option.key === fallback.key)) {
    options.unshift({ key: fallback.key, label: fallback.label, detail: "本地配置", available: true,
      searchText: fallback.label.toLocaleLowerCase(), group: "local-config", groupLabel: "本地配置" });
  }
  if (defaultLabel) options.unshift({ key: "", label: defaultLabel, detail: "", available: true,
    searchText: defaultLabel.toLocaleLowerCase(), group: "default", groupLabel: "默认" });
  return options;
}

export function modelPickerGroups(
  options: readonly ModelPickerOption[], value: string, query: string, showUnavailable: boolean,
): ModelPickerGroup[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const groups = new Map<string, ModelPickerGroup>();
  const current = options.find((option) => option.key === value);
  const matches = (option: ModelPickerOption) => terms.every((term) => option.searchText.includes(term));
  if (current && matches(current)) groups.set("current", { key: "current", label: "当前选择", options: [current] });
  for (const option of options) {
    if (option === current || (!showUnavailable && !option.available) || !matches(option)) continue;
    const key = `provider:${option.group}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, label: option.groupLabel, options: [] };
      groups.set(key, group);
    }
    group.options.push(option);
  }
  return [...groups.values()];
}
