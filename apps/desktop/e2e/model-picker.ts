import assert from "node:assert/strict";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import type { ModelSelection } from "@chili/protocol";
import { modelKey } from "../src/renderer/task-console-model.js";
import { openDesktopSettings } from "./conversation-design.js";

export const deepseekFixtureModel = { provider: "deepseek", model: "deepseek-v4-pro" };

export async function chooseDesktopModel(trigger: Locator, selection: ModelSelection): Promise<void> {
  await trigger.click();
  const picker = trigger.locator("..");
  const key = JSON.stringify(modelKey(selection));
  await picker.getByRole("option", { disabled: false }).and(picker.locator(`[data-model-key=${key}]`)).click();
}

export async function assertModelPicker(page: Page, settings: Locator, artifacts: string): Promise<void> {
  const trigger = settings.getByRole("button", { name: "Task model", exact: true });
  const initial = await trigger.innerText();
  await trigger.click();
  const picker = trigger.locator("..");
  const search = picker.getByRole("combobox", { name: "搜索模型", exact: true });
  const panel = picker.locator(".model-picker-panel");
  await search.waitFor();
  assert.equal(await search.evaluate((node) => node === document.activeElement), true);
  assert.equal(await picker.locator('[role="option"][aria-disabled="true"]').count(), 0);
  const bounds = await panel.boundingBox();
  assert.ok(bounds && bounds.height <= 420 && bounds.width <= 380);
  const current = picker.getByRole("group", { name: "当前选择", exact: true });
  assert.equal(await current.getByRole("option", { selected: true }).count(), 1);
  await search.fill("no-matching-model-fixture");
  await picker.getByRole("status").waitFor();
  await search.press("Enter");
  assert.equal(await trigger.innerText(), initial, "An empty search must not change the model or submit the settings");
  await search.fill("");
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.imeSetComposition", { text: "拼", selectionStart: 1, selectionEnd: 1 });
    assert.equal(await search.inputValue(), "拼");
    await search.press("Escape");
    assert.equal(await panel.isVisible(), true, "Escape during active composition keeps the picker open");
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  } finally {
    await cdp.detach();
  }
  await assertCompositionEscape(search);
  assert.equal(await panel.isVisible(), true, "IME Escape keeps the picker open");
  await search.press("Escape");
  assert.equal(await panel.count(), 0);
  assert.equal(await settings.isVisible(), true, "Escape dismisses only the model picker");
  assert.equal(await trigger.evaluate((node) => node === document.activeElement), true);
  await trigger.press("ArrowDown");
  assert.equal(await search.inputValue(), "");
  await search.press("ArrowDown");
  await search.press("ArrowUp");
  await search.press("Enter");
  assert.equal(await trigger.innerText(), initial, "Keyboard selection preserves the original model after moving back");
  await trigger.click();
  const unavailable = picker.getByRole("button", { name: /^显示不可用模型/ });
  await unavailable.click();
  await search.fill("gpt-5");
  assert.equal(await picker.getByRole("option").count(), 0, "Retired GPT models are absent even with unavailable entries visible");
  await search.fill("");
  const disabled = picker.getByRole("option", { disabled: true }).first();
  await disabled.click({ force: true });
  assert.equal(await trigger.innerText(), initial);
  assert.equal(await panel.isVisible(), true, "Unavailable models cannot be selected");
  await picker.getByRole("button", { name: /^收起不可用模型/ }).click();
  await search.fill("gpt-6.2");
  const sol = picker.getByRole("option", { name: "GPT-6.2 Sol", exact: true });
  await sol.waitFor();
  assert.equal(await picker.getByRole("option").count(), 2);
  await picker.getByRole("option", { name: "GPT-6.2 Astra", exact: true }).waitFor();
  await page.screenshot({ path: join(artifacts, "model-picker.png") });
  await settings.getByRole("heading", { name: "模型与账号", exact: true }).click();
  assert.equal(await panel.count(), 0, "Clicking outside dismisses the picker");

  await trigger.click();
  await sol.click();
  const connection = settings.getByRole("combobox", { name: "模型连接", exact: true });
  for (const provider of ["codex-api", "openai"]) {
    const key = modelKey({ provider, model: "gpt-6.2-sol" });
    await connection.selectOption(key);
    await settings.getByRole("button", { name: "保存设置", exact: true }).click();
    await settings.waitFor({ state: "hidden" });
    const chip = page.getByRole("button", { name: "Composer model", exact: true });
    await chip.click();
    const menu = chip.locator("..");
    await menu.getByRole("combobox").fill("gpt-6.2");
    assert.equal(await menu.getByRole("option").count(), 2);
    const astra = menu.getByRole("option", { name: "GPT-6.2 Astra", exact: true });
    assert.equal(await astra.getAttribute("data-model-key"), modelKey({ provider, model: "gpt-6.2-astra" }));
    await menu.locator(".model-picker-panel").screenshot({ path: join(artifacts, "composer-model-picker.png") });
    await menu.getByRole("combobox").press("Escape");
    await openDesktopSettings(page);
    await settings.getByRole("button", { name: "模型与账号", exact: true }).click();
    assert.equal(await connection.inputValue(), key);
  }
  await chooseDesktopModel(trigger, deepseekFixtureModel);
  await settings.getByRole("button", { name: "保存设置", exact: true }).click();
  await settings.waitFor({ state: "hidden" });
}

/** Exercise Chromium's two composing-key signals without switching the user's macOS input source. */
export async function assertCompositionEscape(input: Locator): Promise<void> {
  await input.focus();
  for (const signal of [{ isComposing: true, keyCode: 27 }, { isComposing: false, keyCode: 229 }]) {
    const handledByIme = await input.evaluate((node, signal) => node.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true, ...signal,
    })), signal);
    assert.ok(handledByIme, "Escape must remain available for the input method to cancel composition");
    assert.equal(await input.evaluate((node) => node === document.activeElement), true);
  }
}
