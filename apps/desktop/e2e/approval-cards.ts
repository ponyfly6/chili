import assert from "node:assert/strict";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Locator, Page } from "playwright-core";
import { openAdvancedTaskDialog } from "./conversation-design.js";

/**
 * Design §6.1 / §11 A1 through real clicks: in 请求批准 the fake model asks
 * for one escalated write outside the workspace, the desktop shows the card,
 * 仅本次 lets the exact command run once, and 拒绝并说明怎么改 runs nothing
 * and hands the explanation back as the next input.
 */
export const APPROVAL_TITLE = "Human approval E2E";
const ACTION_TIMEOUT_MS = 30_000;
const FEEDBACK = "只写工作区里的文件，不要写到外面";

const fixture = (path: string, content: string) => `desktop approval write fixture: ${JSON.stringify({ path, content })}`;

export async function assertHumanApprovalCards(page: Page, temporaryRoot: string, artifacts: string): Promise<void> {
  const outsideDirectory = join(temporaryRoot, "outside-approval");
  await mkdir(outsideDirectory, { recursive: true });
  // The sandbox and the card name canonical paths (/private/var/... on macOS).
  const outside = await realpath(outsideDirectory);
  const approved = join(outside, "approved.txt");
  const denied = join(outside, "denied.txt");

  const dialog = await openAdvancedTaskDialog(page);
  await dialog.getByLabel("Task title", { exact: true }).fill(APPROVAL_TITLE);
  await dialog.getByLabel("What should Chili accomplish?", { exact: true }).fill(fixture(approved, "approved by a person"));
  await dialog.getByLabel("Permission profile", { exact: true }).selectOption("request-approval");
  await dialog.getByRole("button", { name: "Create & run", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: APPROVAL_TITLE, exact: true }).waitFor({ timeout: ACTION_TIMEOUT_MS });

  const card = page.getByRole("region", { name: "需要你的批准", exact: true });
  await card.waitFor({ state: "visible", timeout: ACTION_TIMEOUT_MS });
  await assertCardFacts(card, approved);
  await assertMissing(approved, "Nothing runs before the person decides");
  await page.screenshot({ path: join(artifacts, "approval-card.png") });

  const once = card.getByRole("button", { name: "仅本次", exact: true });
  await once.click();
  // The click locks the card at once, so a second click cannot submit another decision.
  await card.waitFor({ state: "hidden", timeout: ACTION_TIMEOUT_MS });
  await page.locator(".timeline").getByText("I read the file and the tool loop works.", { exact: true }).last()
    .waitFor({ timeout: ACTION_TIMEOUT_MS });
  assert.equal(await readFile(approved, "utf8"), "approved by a person", "仅本次 runs the approved command exactly as shown");

  const composer = page.getByLabel("Message composer", { exact: true });
  await composer.fill(fixture(denied, "must not be written"));
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await card.waitFor({ state: "visible", timeout: ACTION_TIMEOUT_MS });
  await assertCardFacts(card, denied);
  await card.getByRole("button", { name: "拒绝并说明怎么改", exact: true }).click();
  const explanation = card.getByLabel("说明怎么改", { exact: true });
  await explanation.waitFor({ state: "visible" });
  const submit = card.getByRole("button", { name: "提交说明并拒绝", exact: true });
  assert.equal(await submit.isDisabled(), true, "Denying with feedback requires an explanation");
  await explanation.fill(FEEDBACK);
  await page.screenshot({ path: join(artifacts, "approval-card-feedback.png") });
  await submit.click();
  await card.waitFor({ state: "hidden", timeout: ACTION_TIMEOUT_MS });
  await page.locator(".timeline").getByText(`Echo: ${FEEDBACK}`, { exact: true }).waitFor({ timeout: ACTION_TIMEOUT_MS });
  await assertMissing(denied, "A denied command never runs");

  // Keep later scenarios' active conversation counts unchanged.
  await waitForIdleComposer(page);
  await page.getByRole("button", { name: `Task actions for ${APPROVAL_TITLE}`, exact: true }).click();
  const menu = page.getByRole("menu", { name: `Task actions for ${APPROVAL_TITLE}`, exact: true });
  await menu.getByRole("menuitem", { name: "归档会话", exact: true }).click();
  const archive = page.getByRole("dialog", { name: "Archive task?", exact: true });
  await archive.getByRole("button", { name: "归档会话", exact: true }).click();
  await archive.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: APPROVAL_TITLE, exact: true }).waitFor({ state: "hidden", timeout: ACTION_TIMEOUT_MS });
}

async function assertCardFacts(card: Locator, target: string): Promise<void> {
  const text = await card.innerText();
  assert.match(text, /根会话/u);
  assert.match(text, /发起者\s*根 Agent/u);
  assert.ok(text.includes(target), "The card shows the exact command and its target");
  assert.match(text, /前台/u);
  assert.match(text, /模型提供/u);
  assert.match(text, /Approval fixture: write one file outside the workspace/u);
  assert.ok(text.includes(`允许写入文件 ${target}`), "The card lists the exact increment");
  assert.match(text, /仅本次：这次调用及其子进程/u);
  for (const label of ["仅本次", "本会话内同一命令、同一权限不再询问", "拒绝", "拒绝并说明怎么改"]) {
    assert.equal(await card.getByRole("button", { name: label, exact: true }).count(), 1, `The card offers ${label}`);
  }
  assert.equal(await card.getByRole("button", { name: /总是允许/u }).count(), 0, "总是允许 is MCP-only");
}

async function assertMissing(path: string, message: string): Promise<void> {
  await assert.rejects(stat(path), message);
}

async function waitForIdleComposer(page: Page): Promise<void> {
  const deadline = Date.now() + ACTION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await page.locator(".send-button.is-stop").count() === 0 && await page.locator(".composer-status").count() === 0) return;
    await delay(100);
  }
  throw new Error("The approval conversation did not settle");
}
