import { expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConversationTimeline } from "./ConversationTimeline.js";
import type { ControlTransport } from "./transport.js";
import { watchVisibleClock } from "./visible-clock.js";

test("a hidden clock has no interval and refreshes immediately on visibility restore", () => {
  const doc = Object.assign(new EventTarget(), { hidden: true });
  const start = spyOn(globalThis, "setInterval");
  const clear = spyOn(globalThis, "clearInterval");
  let updates = 0;
  const stop = watchVisibleClock(doc, () => updates++);
  try {
    expect(start).not.toHaveBeenCalled();
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(updates).toBe(1);
    const timer = start.mock.results[0]?.value;
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(clear).toHaveBeenCalledWith(timer);
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(updates).toBe(2);
    stop();
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(updates).toBe(2);
  } finally { stop(); start.mockRestore(); clear.mockRestore(); }
});

test("waiting for approval displays a static timeline status even before history loads", () => {
  const html = renderToStaticMarkup(createElement(ConversationTimeline, {
    sessionId: "s", transport: {} as ControlTransport, status: "waiting_for_approval",
  }));
  expect(html).toContain("等待审批");
  expect(html).not.toContain("step-spinner");
  expect(html).not.toContain("正在思考");
});
