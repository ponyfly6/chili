import assert from "node:assert/strict";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import type { ModelSelection } from "@chili/protocol";
import { modelKey } from "../src/renderer/task-console-model.js";

export const deepseekFixtureModel = { provider: "deepseek", model: "deepseek-v4-pro" };

export async function chooseDesktopModel(trigger: Locator, selection: ModelSelection): Promise<void> {
  await trigger.click();
  const picker = trigger.locator("..");
  const key = JSON.stringify(modelKey(selection));
  await picker.getByRole("option", { disabled: false }).and(picker.locator(`[data-model-key=${key}]`)).click();
}

/** The session's model, connection, thinking depth and speed all live in the composer's model menu. */
export async function assertModelPicker(page: Page, artifacts: string): Promise<void> {
  const trigger = page.getByRole("button", { name: "Composer model", exact: true });
  const composer = page.getByLabel("Message composer", { exact: true });
  const initial = await trigger.innerText();
  await trigger.click();
  const picker = trigger.locator("..");
  const search = picker.getByRole("combobox", { name: "搜索模型", exact: true });
  const panel = picker.locator(".model-picker-panel");
  await search.waitFor();
  assert.equal(await search.evaluate((node) => node === document.activeElement), true);
  assert.equal(await picker.locator('[role="option"][aria-disabled="true"]').count(), 0);
  const bounds = await panel.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(bounds && bounds.width <= 380 && bounds.y >= 0 && (!viewport || bounds.y + bounds.height <= viewport.height),
    "The composer model menu stays narrow and inside the window");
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
  assert.equal(await composer.isVisible(), true, "Escape dismisses only the model picker");
  assert.equal(await trigger.evaluate((node) => node === document.activeElement), true);
  await trigger.press("ArrowDown");
  assert.equal(await search.inputValue(), "");
  await search.press("ArrowDown");
  await search.press("ArrowUp");
  await search.press("Enter");
  assert.equal(await trigger.innerText(), initial, "Keyboard selection preserves the original model after moving back");
  await trigger.click();
  assert.equal(await picker.getByRole("button", { name: /不可用模型/ }).count(), 0, "Unconfigured sources add no unavailable section");
  assert.equal(await picker.getByRole("option", { disabled: true }).count(), 0, "Only models with a connected source are listed");
  for (const retired of ["gpt-5", "gpt-6.1", "gpt-6-sol", "gpt-6-astra"]) {
    await search.fill(retired);
    assert.equal(await picker.getByRole("option").count(), 0, `Retired ${retired} models are absent`);
  }
  await search.fill("gpt-6.2");
  const sol = picker.getByRole("option", { name: "GPT-6.2 Sol", exact: true });
  await sol.waitFor();
  assert.equal(await picker.getByRole("option").count(), 2);
  await picker.getByRole("option", { name: "GPT-6.2 Astra", exact: true }).waitFor();
  await page.screenshot({ path: join(artifacts, "model-picker.png") });
  await page.locator(".timeline").click({ position: { x: 8, y: 8 } });
  assert.equal(await panel.count(), 0, "Clicking outside dismisses the picker");

  await trigger.click();
  await sol.click();
  await waitForChip(trigger, /GPT-6\.2 Sol/u);
  const labels: Record<string, string> = { "codex-api": "Third-party API", openai: "OpenAI API" };
  for (const provider of ["codex-api", "openai"]) {
    await reopenMenu(trigger, panel);
    const route = () => picker.getByRole("radiogroup", { name: "连接", exact: true }).getByRole("radio", { name: labels[provider]!, exact: true });
    if (await route().getAttribute("aria-checked") !== "true") {
      await route().click();
      await reopenMenu(trigger, panel);
    }
    assert.equal(await route().getAttribute("aria-checked"), "true", `The ${provider} connection is selected for the session`);
    await search.fill("gpt-6.2");
    assert.equal(await picker.getByRole("option").count(), 2);
    const astra = picker.getByRole("option", { name: "GPT-6.2 Astra", exact: true });
    assert.equal(await astra.getAttribute("data-model-key"), modelKey({ provider, model: "gpt-6.2-astra" }));
    await panel.screenshot({ path: join(artifacts, `composer-model-picker-${provider}.png`) });
    await search.press("Escape");
  }

  // Speed is a session choice next to thinking depth, and the chip names the faster tier.
  await reopenMenu(trigger, panel);
  const speed = (name: string) => picker.getByRole("radiogroup", { name: "速度", exact: true }).getByRole("radio", { name, exact: true });
  assert.equal(await speed("标准").getAttribute("aria-checked"), "true");
  await speed("快速").click();
  await waitForChip(trigger, /快速/u);
  await reopenMenu(trigger, panel);
  assert.equal(await speed("快速").getAttribute("aria-checked"), "true");
  await speed("标准").click();
  await waitForChip(trigger, /^(?!.*快速)/u);
  await panel.waitFor({ state: "hidden", timeout: 1_500 }).catch(() => undefined);
  if (await panel.isVisible()) await search.press("Escape");
  await chooseDesktopModel(trigger, deepseekFixtureModel);
  await waitForChip(trigger, /DeepSeek/u);
}

/** A session change disables the composer controls while it applies, which closes the menu; open it again once settled. */
async function reopenMenu(trigger: Locator, panel: Locator): Promise<void> {
  await panel.waitFor({ state: "hidden", timeout: 1_500 }).catch(() => undefined);
  if (await panel.isVisible()) return;
  for (let attempt = 0; attempt < 200 && !(await trigger.isEnabled()); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  await trigger.click();
  await panel.waitFor();
}

async function waitForChip(trigger: Locator, pattern: RegExp): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (pattern.test(await trigger.innerText())) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.match(await trigger.innerText(), pattern);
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
