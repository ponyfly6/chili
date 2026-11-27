import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright-core";
import type { DesktopPalette, DesktopTheme } from "../src/shared/appearance.js";
import { openDesktopSettings } from "./conversation-design.js";

const backgrounds: Record<DesktopPalette, { light: string; dark: string }> = {
  mist: { light: "rgb(255, 255, 255)", dark: "rgb(17, 18, 20)" },
  paper: { light: "rgb(250, 248, 245)", dark: "rgb(24, 23, 21)" },
  sage: { light: "rgb(252, 253, 252)", dark: "rgb(17, 21, 19)" },
  sea: { light: "rgb(251, 252, 253)", dark: "rgb(16, 19, 24)" },
};
const BRAND_CHILI_RED = "rgb(224, 62, 34)";

export async function assertDesktopAppearance(page: Page, artifacts: string): Promise<void> {
  await page.emulateMedia({ colorScheme: "light" });
  await assertTheme(page, "mist", "system", "light");
  const dialog = await openDesktopSettings(page);
  const select = dialog.getByLabel("颜色主题", { exact: true });
  assert.equal(await select.inputValue(), "system");
  assert.equal(await page.locator(".app-shell").evaluate((element) => element instanceof HTMLElement && element.inert), true);
  await select.selectOption("dark");
  await assertTheme(page, "mist", "dark", "dark");
  await page.screenshot({ path: join(artifacts, "appearance-dark.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.emulateMedia({ colorScheme: "light" });
  await assertTheme(page, "mist", "dark", "dark");
  await select.selectOption("light");
  await assertTheme(page, "mist", "light", "light");
  for (const [palette, label] of [["mist", "极简"], ["paper", "暖纸"], ["sage", "松墨"], ["sea", "靛海"]] as const) {
    await dialog.getByRole("radio", { name: label, exact: true }).check();
    await assertTheme(page, palette, "light", "light");
    await page.screenshot({ path: join(artifacts, `appearance-${palette}.png`) });
    await select.selectOption("dark");
    await assertTheme(page, palette, "dark", "dark");
    await select.selectOption("light");
  }
  for (const [font, label] of [["system", "系统"], ["rounded", "圆润"], ["humanist", "人文"]] as const) {
    await dialog.getByRole("radio", { name: label, exact: true }).check();
    await page.waitForFunction((font) => document.documentElement.dataset.font === font, font);
  }
  await dialog.getByRole("radio", { name: "暖纸", exact: true }).check();
  await dialog.getByRole("radio", { name: "圆润", exact: true }).check();
  await dialog.getByLabel("正文大小", { exact: true }).selectOption("large");
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".composer textarea")!).fontSize === "16px");
  await page.emulateMedia({ colorScheme: "dark" });
  await assertTheme(page, "paper", "light", "light");
  await page.screenshot({ path: join(artifacts, "appearance-light.png") });
  await select.selectOption("system");
  await assertTheme(page, "paper", "system", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await assertTheme(page, "paper", "system", "light");
  await select.selectOption("light");
  await assertTheme(page, "paper", "light", "light");
  await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.locator(".app-shell").evaluate((element) => element instanceof HTMLElement && element.inert), false);
  await page.reload();
  await assertDesktopAppearanceRestored(page);
  await page.screenshot({ path: join(artifacts, "workspace-light.png") });
}

export async function assertDesktopAppearanceRestored(page: Page): Promise<void> {
  await page.emulateMedia({ colorScheme: "dark" });
  await assertTheme(page, "paper", "light", "light");
  const dialog = await openDesktopSettings(page);
  assert.equal(await dialog.getByLabel("颜色主题", { exact: true }).inputValue(), "light");
  assert.equal(await dialog.getByRole("radio", { name: "暖纸", exact: true }).isChecked(), true);
  assert.equal(await dialog.getByRole("radio", { name: "圆润", exact: true }).isChecked(), true);
  assert.equal(await dialog.getByLabel("正文大小", { exact: true }).inputValue(), "large");
  const typography = await page.locator(".composer textarea").evaluate((node) => {
    const style = getComputedStyle(node);
    return { font: style.fontFamily, size: style.fontSize };
  });
  assert.match(typography.font, /ui-rounded/);
  assert.equal(typography.size, "16px");
  await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
}

async function assertTheme(page: Page, palette: DesktopPalette, preference: DesktopTheme, resolved: "light" | "dark"): Promise<void> {
  const background = backgrounds[palette][resolved];
  await page.waitForFunction(({ palette, preference, background, brandRed }) => {
    const conversation = document.querySelector(".conversation");
    const chiliBody = document.querySelector(".chili-body");
    return document.documentElement.dataset.palette === palette && document.documentElement.dataset.theme === preference
      && conversation && getComputedStyle(conversation).backgroundColor === background
      && (!chiliBody || getComputedStyle(chiliBody).fill === brandRed);
  }, { palette, preference, background, brandRed: BRAND_CHILI_RED });
}
