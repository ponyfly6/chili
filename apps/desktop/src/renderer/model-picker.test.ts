import { expect, test } from "bun:test";
import type { RuntimeModelDescriptor } from "@chili/protocol";
import { modelPickerGroups, modelPickerOptions } from "./model-picker.js";
import { modelKey } from "./task-console-model.js";

const api = { provider: "codex-api", model: "gpt-6.2-sol", displayName: "GPT-6.2 Sol" };
const oauth = { ...api, provider: "openai-codex" };
const astra = { ...api, model: "gpt-6.2-astra", displayName: "GPT-6.2 Astra" };
const models: RuntimeModelDescriptor[] = [api, oauth, { ...astra, provider: oauth.provider }, astra];

test("the picker lists each model ID once and keeps the selected connection when switching models", () => {
  for (const current of [oauth, api]) {
    const options = modelPickerOptions(models, modelKey(current));
    const groups = modelPickerGroups(options, "GPT 6.2", false);
    expect(groups.map((group) => group.label)).toEqual(["当前选择", "模型"]);
    expect(groups.flatMap((group) => group.options.map((option) => option.key))).toEqual([
      modelKey(current), modelKey({ ...astra, provider: current.provider }),
    ]);
    expect(modelPickerGroups(options, "oauth", true)).toEqual([]);
  }
});

test("with no matching preferred connection, use configured OAuth or the available API", () => {
  expect(modelPickerOptions(models, "")[0]?.key).toBe(modelKey(oauth));
  const options = modelPickerOptions([api, { ...oauth, available: false }], modelKey(oauth));
  expect(options).toHaveLength(1);
  expect(options[0]).toMatchObject({ selected: true, available: true, key: modelKey(api) });
});

test("models with no available connection are hidden except when currently selected or explicitly expanded", () => {
  const unavailable = [{ ...api, available: false }, { ...oauth, available: false }];
  const options = modelPickerOptions(unavailable, "");
  expect(modelPickerGroups(options, "", false)).toHaveLength(0);
  expect(modelPickerGroups(options, "", true)[0]?.options).toHaveLength(1);
  const selected = modelPickerOptions(unavailable, modelKey(oauth));
  expect(modelPickerGroups(selected, "", false)[0]?.options[0]).toMatchObject({ key: modelKey(oauth), available: false });
});

test("current local configurations and the default reviewer keep their exact selection", () => {
  const local = { ...api, provider: "local-configuration" };
  const options = modelPickerOptions(models, modelKey(local), local, "使用默认模型");
  expect(options).toHaveLength(3);
  expect(options.find((option) => option.selected)?.key).toBe(modelKey(local));
  expect(modelPickerOptions(models, "", undefined, "使用默认模型")[0]).toMatchObject({ key: "", selected: true });
});

test("similar display names with distinct model IDs remain independent choices", () => {
  expect(modelPickerOptions([api, { ...api, model: "gpt-other" }], "")).toHaveLength(2);
});
