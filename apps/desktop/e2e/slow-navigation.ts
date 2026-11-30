import assert from "node:assert/strict";
import type { ElectronApplication, Page } from "playwright-core";
import type { ChiliDesktopApi } from "../src/shared/contracts.js";
import { EMPTY_CONVERSATION_HEADING } from "./conversation-design.js";

/** Hold one sidecar endpoint in this test's Electron main process. Other reads, events and IPC stay live. */
async function withHeldRead(app: ElectronApplication, pathname: string,
  act: () => Promise<void>, whileHeld: () => Promise<void>): Promise<void> {
  const gate = await app.evaluateHandle((_, path) => {
    const fetchNow = globalThis.fetch;
    let release!: () => void;
    let notify!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const requested = new Promise<void>((resolve) => { notify = resolve; });
    globalThis.fetch = (async (input, init) => {
      const response = await fetchNow(input, init);
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "127.0.0.1" && url.pathname === path) {
        notify();
        await held;
      }
      return response;
    }) as typeof fetch;
    return { requested, finish() { globalThis.fetch = fetchNow; release(); } };
  }, pathname);
  try {
    await act();
    await gate.evaluate(({ requested }) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The navigation did not reach the held sidecar endpoint")), 5_000);
      void requested.then(() => { clearTimeout(timer); resolve(); });
    }));
    await whileHeld();
  } finally {
    await gate.evaluate((control) => control.finish());
    await gate.dispose();
  }
}

async function assertConversationStays(page: Page, title: string, message: string | undefined, durationMs: number): Promise<void> {
  const mismatch = await page.evaluate(async (expected) => {
    const until = performance.now() + expected.durationMs;
    do {
      await new Promise(requestAnimationFrame);
      const heading = document.querySelector(".title-context h1")?.textContent;
      const transcript = document.querySelector(".timeline")?.textContent;
      if (heading !== expected.title || (expected.message !== undefined && !transcript?.includes(expected.message))) {
        return { heading, transcript: transcript?.slice(0, 200) };
      }
    } while (performance.now() < until);
    return null;
  }, { title, message, durationMs });
  assert.equal(mismatch, null, `The displayed conversation changed mid-navigation: ${JSON.stringify(mismatch)}`);
}

/** No task is left marked as opening, and the highlighted row is the conversation on screen. */
async function assertSettledOn(page: Page, title: string): Promise<void> {
  assert.equal(await page.locator(".session-row[aria-busy=true]").count(), 0, "A superseded task is still marked as opening");
  assert.deepEqual(await page.locator(".project-active .session-row.selected .session-title").allTextContents(), [title]);
  assert.equal(await page.locator(".floating-alert [role=alert]").count(), 0, "A slow read surfaced as an error");
}

export async function assertSlowProjectOpen(app: ElectronApplication, page: Page, title: string, message: string): Promise<void> {
  // The new project's runtime cannot become healthy yet, so nothing can replace the current view.
  await withHeldRead(app, "/health", () => page.getByRole("button", { name: "Add project", exact: true }).click(),
    () => assertConversationStays(page, title, message, 600));
}

export async function assertSlowSessionNavigation(app: ElectronApplication, page: Page, originalTitle: string, originalMessage: string): Promise<void> {
  const row = (title: string) => page.locator(".project-active .session-row").filter({ has: page.getByText(title, { exact: true }) });
  const more = page.locator(".project-active").getByRole("button", { name: /^展开更多会话/u });
  while (await more.count()) await more.click();
  const sessions = await page.evaluate(() => (window as unknown as { chiliDesktop: ChiliDesktopApi }).chiliDesktop.invoke({ type: "sessions.list" }));
  const title = (n: number) => `Sidebar conversation ${n}`;
  const historyPath = (n: number) => {
    const session = sessions.find((item) => item.title === title(n));
    assert.ok(session, `Missing cold session fixture ${n}`);
    return `/sessions/${session.id}/history`;
  };

  // A slow first page delays the task only briefly: it opens while the read is still held, and
  // its messages arrive once the read finishes.
  await withHeldRead(app, historyPath(9), () => row(title(9)).click(),
    () => page.getByRole("heading", { name: title(9), exact: true }).waitFor());
  await page.locator(".timeline .message-user").getByText(title(9), { exact: true }).waitFor();
  await assertSettledOn(page, title(9));

  // Choosing the conversation on screen abandons a slower task chosen just before it.
  await withHeldRead(app, historyPath(10), () => row(title(10)).click(), () => row(title(9)).click());
  await assertConversationStays(page, title(9), title(9), 450);
  await assertSettledOn(page, title(9));

  // So does starting a new conversation.
  await withHeldRead(app, historyPath(11), () => row(title(11)).click(), async () => {
    await page.getByRole("button", { name: "New task", exact: true }).click();
    await page.getByRole("heading", { name: EMPTY_CONVERSATION_HEADING }).waitFor();
  });
  await assertConversationStays(page, "新会话", undefined, 450);
  assert.equal(await page.locator(".session-row[aria-busy=true]").count(), 0, "A superseded task is still marked as opening");

  await row(originalTitle).click();
  await page.getByRole("heading", { name: originalTitle, exact: true }).waitFor();
  await page.locator(".timeline").getByText(originalMessage).first().waitFor();
  await page.locator(".project-active").getByRole("button", { name: "收起更多会话", exact: true }).click();
}
