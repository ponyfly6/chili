import assert from "node:assert/strict";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";

export async function openDesktopSettings(page: Page) {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.waitFor();
  return dialog;
}

export async function startEmptyConversation(page: Page): Promise<void> {
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await page.getByRole("heading", { name: EMPTY_CONVERSATION_HEADING }).waitFor();
  await page.waitForFunction(() => {
    const composer = document.querySelector<HTMLTextAreaElement>('[aria-label="Message composer"]');
    return Boolean(composer && !composer.disabled);
  });
}

/** Switching into full access asks for an explicit acknowledgement unless it is already the current profile. */
export async function acknowledgeFullAccess(scope: Locator): Promise<void> {
  const acknowledgement = scope.getByRole("checkbox", { name: "确认开启完全访问", exact: true });
  if (await acknowledgement.count()) await acknowledgement.check();
}

export const EMPTY_CONVERSATION_HEADING = /想做点什么？$/u;

/** The sidebar search is always visible; focusing it reveals the active/archived filter. */
export async function openSessionSearch(page: Page) {
  const search = page.getByRole("searchbox", { name: "Search tasks", exact: true });
  await search.click();
  return search;
}

export async function closeSessionSearch(page: Page): Promise<void> {
  const search = page.getByRole("searchbox", { name: "Search tasks", exact: true });
  await search.click();
  await search.press("Escape");
}

/** Wait after observing this turn's response, not immediately after submission. */
export async function waitForConversationIdle(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const composer = document.querySelector<HTMLTextAreaElement>('[aria-label="Message composer"]');
    const settings = document.querySelector<HTMLButtonElement>('[aria-label="Task runtime settings"]');
    return Boolean(composer && !composer.disabled && composer.value === "" && settings && !settings.disabled
      && !document.querySelector(".send-button.is-stop") && !document.querySelector(".composer-status")
      && !document.querySelector(".conversation-process.process-running") && !document.querySelector(".work-summary.active"));
  });
}

export async function openAdvancedTaskDialog(page: Page) {
  const composer = page.getByLabel("Message composer", { exact: true });
  if (await composer.isDisabled()) {
    const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await startEmptyConversation(page);
  }
  await composer.fill("/advanced");
  await composer.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Create a new task", exact: true });
  await dialog.waitFor();
  return dialog;
}

let artifactsDirectory = "";

export async function assertConversationDesign(page: Page, artifacts: string): Promise<void> {
  artifactsDirectory = artifacts;
  await page.getByRole("heading", { name: EMPTY_CONVERSATION_HEADING }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0, "A fresh workspace must offer the composer directly");
  assert.equal(await page.locator(".conversation-heading").count(), 0, "The title lives only in the single titlebar row");
  await page.locator(".titlebar").getByRole("heading", { name: "新会话", exact: true }).waitFor();
  await page.getByRole("button", { name: "Composer model", exact: true }).waitFor();
  await page.getByRole("button", { name: "Permission mode", exact: true }).waitFor();
  assert.equal(await page.locator(".inspector").count(), 0);
  assert.equal(await page.getByRole("button", { name: /workbench/i }).count(), 0);
  await page.screenshot({ path: join(artifacts, "conversation-new.png") });
  await page.locator(".workspace-picker").screenshot({ path: join(artifacts, "sidebar-settings.png") });
  const composer = page.getByLabel("Message composer", { exact: true });
  await composer.fill("hello conversation redesign");
  await composer.press("Shift+Enter");
  assert.equal(await composer.inputValue(), "hello conversation redesign\n", "Shift+Enter inserts a newline without sending");
  await composer.press("Enter");
  await page.getByText("Echo: hello conversation redesign", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Send message", exact: true }).waitFor();
  await page.getByRole("heading", { name: "hello conversation redesign", exact: true }).waitFor();
  assert.equal(await page.locator(".timeline .message-user").count(), 1, "The first prompt is submitted once");
  assert.equal(await page.getByText("Echo: hello conversation redesign", { exact: true }).count(), 1, "Replies appear only once in the conversation");
  await composer.fill("continue this conversation");
  await composer.press("Enter");
  await page.getByText("Echo: continue this conversation", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Send message", exact: true }).waitFor();
  assert.equal(await page.locator(".timeline .message-user").count(), 2, "Follow-up messages stay in the same conversation");
  assert.equal(await page.locator(".timeline .message-assistant").count(), 2);
  assert.equal(await page.getByRole("region", { name: "成果", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: /^(成果|并排查看)$/ }).count(), 0);
  await page.screenshot({ path: join(artifacts, "conversation-chat.png") });
  await composer.fill("/");
  await page.getByRole("listbox", { name: "斜杠命令", exact: true }).waitFor();
  await composer.press("Escape");
  await composer.fill("保留这条未发送的想法");
  const settings = await openDesktopSettings(page);
  for (const name of ["模型与账号", "权限与协作", "工具与技能", "偏好与记忆", "手机连接", "通用"]) {
    await settings.getByRole("button", { name, exact: true }).click();
    await settings.getByRole("heading", { name, exact: true }).waitFor();
  }
  assert.equal(await settings.getByRole("checkbox", { name: /完成后直接查看成果/ }).count(), 0,
    "Deliveries are opened intentionally from the conversation rather than automatically replacing it");
  await settings.getByRole("checkbox", { name: /默认展开工作过程/ }).check();
  await settings.getByRole("button", { name: "模型与账号", exact: true }).click();
  await settings.getByRole("article", { name: "DeepSeek", exact: true }).waitFor();
  await page.screenshot({ path: join(artifacts, "conversation-settings.png") });
  await settings.getByRole("button", { name: "工具与技能", exact: true }).click();
  const heading = settings.getByRole("heading", { name: "工具连接 · MCP", exact: true });
  const main = page.locator(".workspace-grid");
  const before = [await main.boundingBox(), await heading.boundingBox()];
  await settings.getByRole("button", { name: "连接 unavailable-fixture", exact: true }).click();
  const alert = settings.getByRole("alert").filter({ hasText: /连接失败|连接未成功/ });
  await alert.waitFor();
  assert.equal(await page.getByRole("alert").filter({ hasText: /连接失败|连接未成功/ }).count(), 1);
  assert.equal(await alert.locator("xpath=ancestor::aside").evaluate((element) => getComputedStyle(element).position), "fixed");
  assert.deepEqual([await main.boundingBox(), await heading.boundingBox()], before, "A connection failure must not reflow the work area or settings");
  await page.screenshot({ path: join(artifacts, "connection-error-alert.png") });
  await settings.getByRole("button", { name: "关闭错误提示", exact: true }).click();
  await alert.waitFor({ state: "hidden" });
  assert.equal(await settings.isVisible(), true, "Dismissing the alert keeps settings open");
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  assert.equal(await composer.inputValue(), "保留这条未发送的想法", "Opening commands and settings must preserve an existing draft");
  await composer.fill("/mod");
  await composer.press("Enter");
  await settings.getByRole("heading", { name: "模型与账号", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  const sessionsBeforeDraft = await page.locator(".project-active .session-row").count();
  await page.keyboard.press("Meta+n");
  await page.getByRole("heading", { name: EMPTY_CONVERSATION_HEADING }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0, "New conversation must never open the advanced configuration form");
  assert.equal(await composer.inputValue(), "");
  await page.waitForTimeout(400);
  assert.equal(await page.locator(".project-active .session-row").count(), sessionsBeforeDraft,
    "A new conversation is a draft until its first message, so it never adds an empty sidebar row");
  await assertComposerChoices(page);
  await assertProjectSessionList(page, artifacts);
}

async function assertProjectSessionList(page: Page, artifacts: string): Promise<void> {
  const composer = page.getByLabel("Message composer", { exact: true });
  const project = page.locator(".project-active");
  const rows = project.locator(".session-row");
  for (let index = 1; index <= 11; index++) {
    if (index > 1) await startEmptyConversation(page);
    const title = `Sidebar conversation ${index}`;
    await composer.fill(title);
    await composer.press("Enter");
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    await page.getByText(`Echo: ${title}`, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Send message", exact: true }).waitFor();
  }
  assert.equal(await rows.count(), 5, "A directory initially shows only five conversations");
  await composer.fill("保留折叠时的草稿");
  await project.getByRole("button", { name: "收起 workspace 的会话", exact: true }).click();
  assert.equal(await rows.count(), 0);
  assert.equal(await composer.inputValue(), "保留折叠时的草稿");
  await page.getByRole("heading", { name: "Sidebar conversation 11", exact: true }).waitFor();
  await project.getByRole("button", { name: "展开 workspace 的会话", exact: true }).press("Enter");
  assert.equal(await rows.count(), 5, "Reopening a directory resets it to the compact list");
  const more = project.getByRole("button", { name: /^展开更多会话/ });
  await more.click();
  assert.equal(await rows.count(), 10, "Each expansion reveals five more conversations");
  await more.click();
  assert.equal(await rows.count(), 12);
  assert.equal(await more.count(), 0, "The expansion button disappears after the last page");
  const recentDraft = "只属于第十一个会话的草稿";
  const olderDraft = "只属于较早会话的草稿";
  await composer.fill(recentDraft);
  await rows.filter({ has: page.getByText("hello conversation redesign", { exact: true }) }).click();
  await page.getByRole("heading", { name: "hello conversation redesign", exact: true }).waitFor();
  await composer.fill(olderDraft);
  await rows.filter({ has: page.getByText("Sidebar conversation 11", { exact: true }) }).click();
  await page.getByRole("heading", { name: "Sidebar conversation 11", exact: true }).waitFor();
  assert.equal(await composer.inputValue(), recentDraft, "Same-directory conversation switching restores each draft");
  await rows.filter({ has: page.getByText("hello conversation redesign", { exact: true }) }).click();
  await page.getByRole("heading", { name: "hello conversation redesign", exact: true }).waitFor();
  assert.equal(await composer.inputValue(), olderDraft, "Returning to an older conversation preserves its independent draft");
  await composer.fill("");
  await project.getByRole("button", { name: "收起更多会话", exact: true }).click();
  assert.equal(await rows.count(), 5);
  assert.equal(await rows.filter({ has: page.getByText("hello conversation redesign", { exact: true }) }).count(), 1,
    "An older current conversation remains visible when the list is shortened");
  await page.screenshot({ path: join(artifacts, "sidebar-compact.png") });
  await project.getByRole("button", { name: "Open project workspace", exact: true }).click();
  assert.equal(await rows.count(), 0, "The active directory name can also collapse the list");
  const search = await openSessionSearch(page);
  await search.fill("Sidebar conversation 1");
  await rows.nth(2).waitFor();
  assert.equal(await rows.count(), 3, "Search reaches conversations outside the initial page and reveals the directory");
  await search.fill("no matching conversation");
  assert.equal(await rows.count(), 0);
  await project.getByText("没有找到匹配的会话。", { exact: true }).waitFor();
  await closeSessionSearch(page);
  await rows.nth(4).waitFor();
  assert.equal(await rows.count(), 5);
  await project.getByRole("button", { name: "收起 workspace 的会话", exact: true }).click();
  await startEmptyConversation(page);
  await project.getByRole("button", { name: "收起 workspace 的会话", exact: true }).waitFor();
  await rows.nth(4).waitFor();
  assert.equal(await rows.count(), 5, "A new conversation is revealed even if the directory was collapsed");
}

/** The composer exposes model, thinking depth, and permission without opening settings. */
async function assertComposerChoices(page: Page): Promise<void> {
  const model = page.getByRole("button", { name: "Composer model", exact: true });
  assert.ok((await model.innerText()).trim(), "The model chip names the model that will answer");
  // Fixture runtimes without a model catalog keep the chip as a disabled default label.
  if (await model.isEnabled()) {
    await model.click();
    await page.getByRole("combobox", { name: "搜索模型", exact: true }).waitFor();
    await page.screenshot({ path: join(artifactsDirectory, "composer-model-picker.png") });
    await page.keyboard.press("Escape");
    await page.getByRole("combobox", { name: "搜索模型", exact: true }).waitFor({ state: "hidden" });
  }
  const permission = page.getByRole("button", { name: "Permission mode", exact: true });
  await permission.click();
  const menu = page.getByRole("menu", { name: "权限模式", exact: true });
  await menu.waitFor();
  await menu.getByRole("menuitemradio", { checked: true }).waitFor();
  await page.screenshot({ path: join(artifactsDirectory, "composer-permission-menu.png") });
  const fullAccess = menu.getByRole("menuitemradio", { name: /^完全访问/u });
  if (await fullAccess.getAttribute("aria-checked") === "true") {
    await page.keyboard.press("Escape");
  } else {
    // Leaving automated review from the chip asks first; cancelling keeps the current profile.
    await fullAccess.click();
    const confirm = page.getByRole("dialog", { name: "切换到完全访问？", exact: true });
    await confirm.waitFor();
    await page.screenshot({ path: join(artifactsDirectory, "full-access-confirm.png") });
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await confirm.waitFor({ state: "hidden" });
    assert.notEqual((await permission.innerText()).trim(), "完全访问", "Cancelling the confirmation keeps the current profile");
  }
  await menu.waitFor({ state: "hidden" });
}

export async function openPhoneSettings(page: Page) {
  const dialog = await openDesktopSettings(page);
  await dialog.getByRole("button", { name: "手机连接", exact: true }).click();
  await dialog.locator(".remote-panel-embedded").waitFor();
  return dialog;
}
