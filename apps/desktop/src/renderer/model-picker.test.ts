import { expect, test } from "bun:test";
import type { RuntimeModelDescriptor } from "@chili/protocol";
import { modelPickerGroups, modelPickerOptions } from "./model-picker.js";
import { modelKey } from "./task-console-model.js";

const models: RuntimeModelDescriptor[] = [
  { provider: "openai", providerDisplayName: "OpenAI", model: "gpt-test", displayName: "GPT Test", available: false },
  { provider: "openai-codex", providerDisplayName: "ChatGPT", model: "gpt-test", displayName: "GPT Test", available: true },
  { provider: "minimax", providerDisplayName: "MiniMax", model: "minimax-test", displayName: "MiniMax Test", available: true },
  { provider: "custom", providerDisplayName: "Office", connectionLabel: "Team account", model: "custom-model" },
];

test("current selection appears once at the top; unavailable models stay hidden", () => {
  const groups = modelPickerGroups(modelPickerOptions(models), modelKey(models[2]!), "", false);
  expect(groups[0]?.label).toBe("当前选择");
  expect(groups[0]?.options[0]?.key).toBe(modelKey(models[2]!));
  expect(groups.flatMap((group) => group.options).map((option) => option.key)).toEqual([
    modelKey(models[2]!), modelKey(models[1]!), modelKey(models[3]!),
  ]);
});

test("same model from distinct sources keeps its exact provider selection", () => {
  const groups = modelPickerGroups(modelPickerOptions(models), "", "GPT test", true);
  expect(groups.map((group) => group.label)).toEqual(["OpenAI", "ChatGPT"]);
  expect(groups[0]?.options[0]?.available).toBe(false);
  expect(groups[1]?.options[0]?.key).toBe(modelKey(models[1]!));
});

test("search matches model IDs, source names and connection labels across terms", () => {
  const options = modelPickerOptions(models);
  expect(modelPickerGroups(options, "", " GPT  chatgpt ", false)[0]?.options[0]?.key).toBe(modelKey(models[1]!));
  expect(modelPickerGroups(options, "", "team custom-model", false)[0]?.label).toBe("Office");
  expect(modelPickerGroups(options, "", "does not exist", true)).toEqual([]);
});

test("an unavailable current selection remains visible without becoming selectable", () => {
  const groups = modelPickerGroups(modelPickerOptions(models), modelKey(models[0]!), "", false);
  expect(groups[0]?.options[0]?.available).toBe(false);
  expect(groups[0]?.options[0]?.key).toBe(modelKey(models[0]!));
});

test("reviewer default and a missing local model retain their original keys", () => {
  const fallback = { key: '["local","my-model"]', label: "My local model" };
  const options = modelPickerOptions(models, fallback, "使用默认模型");
  expect(options[0]?.key).toBe("");
  expect(modelPickerGroups(options, fallback.key, "", false)[0]?.options[0]).toMatchObject({ key: fallback.key, available: true });
  expect(modelPickerOptions(models, { key: modelKey(models[0]!), label: "Existing model" }).length).toBe(models.length);
});
