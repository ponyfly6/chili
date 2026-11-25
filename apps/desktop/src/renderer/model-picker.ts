import type { ModelSelection, RuntimeModelDescriptor } from "@chili/protocol";
import { modelKey } from "./task-console-model.js";

export interface ModelPickerOption {
  key: string;
  label: string;
  available: boolean;
  selected: boolean;
  searchText: string;
}

export interface ModelPickerGroup {
  key: string;
  label: string;
  options: ModelPickerOption[];
}

export function modelPickerOptions(
  models: readonly RuntimeModelDescriptor[], value: string, fallback?: ModelSelection, defaultLabel?: string,
): ModelPickerOption[] {
  const catalog = fallback && !models.some((model) => modelKey(model) === modelKey(fallback))
    ? [...models, fallback] : models;
  const current = catalog.find((model) => modelKey(model) === value);
  const byModel = new Map<string, RuntimeModelDescriptor[]>();
  for (const route of catalog) {
    const routes = byModel.get(route.model);
    if (routes) routes.push(route);
    else byModel.set(route.model, [route]);
  }

  const options: ModelPickerOption[] = [];
  for (const routes of byModel.values()) {
    const available = routes.filter((route) => route.available !== false);
    // Models without a connected source stay out of the list; the current choice remains visible.
    if (!available.length && current?.model !== routes[0]!.model) continue;
    const route = available.find((route) => route.provider === current?.provider)
      ?? available.find((route) => route.provider === "openai-codex")
      ?? available[0] ?? routes.find((route) => route === current) ?? routes[0]!;
    const label = route.displayName ?? routes.find((route) => route.displayName)?.displayName ?? route.model;
    options.push({
      key: modelKey(route), label, available: available.length > 0, selected: current?.model === route.model,
      searchText: [route.model, ...routes.map((item) => item.displayName)].join(" ").toLocaleLowerCase(),
    });
  }
  if (defaultLabel) options.unshift({ key: "", label: defaultLabel, available: true, selected: value === "",
    searchText: defaultLabel.toLocaleLowerCase() });
  return options;
}

export function modelPickerGroups(options: readonly ModelPickerOption[], query: string): ModelPickerGroup[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const visible = options.filter((option) => terms.every((term) => option.searchText.includes(term)));
  return [
    { key: "current", label: "当前选择", options: visible.filter((option) => option.selected) },
    { key: "models", label: "模型", options: visible.filter((option) => !option.selected) },
  ].filter((group) => group.options.length);
}
