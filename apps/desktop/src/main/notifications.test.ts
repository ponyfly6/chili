import { expect, test } from "bun:test";
import type { ChiliEvent } from "@chili/protocol";
import { DesktopNotificationGate, desktopNotificationForEvent, WORK_SETTLE_DELAY_MS, type DesktopNotificationContent } from "./notifications.js";

test("native notifications only request clarification and never include untrusted runtime content", () => {
  const secret = "Bearer secret-token /private/workspace do-not-leak";
  const approval = desktopNotificationForEvent(event("approval.requested", {
    approvalId: "approval_1",
    permission: secret,
    patterns: [secret],
  }));
  const input = desktopNotificationForEvent(event("user_input.requested", {
    inputId: "input_1",
    callId: "call_1",
    questions: [{ id: "answer", header: "Answer", question: secret, options: [] }],
  }));

  expect(approval).toBeUndefined();
  expect(input).toEqual({ title: "Chili 需要你的回复", body: "有任务在等你回答。" });
  expect(JSON.stringify([approval, input])).not.toContain(secret);

  // A decidable human card asks for the person, still without its untrusted action text.
  const card = desktopNotificationForEvent(event("approval.requested", {
    approvalId: "approval_2", permission: "bash", patterns: [], revision: 1,
    card: { rootSessionId: "root", rootTurnId: "turn", actorSessionId: "root", toolName: "bash", action: secret,
      cwd: "/private/workspace", background: false, grants: [], options: ["allow_once", "deny"], planDigest: "plan" },
  }));
  expect(card).toEqual({ title: "Chili 需要你的批准", body: "有操作在等你批准。" });
  expect(JSON.stringify(card)).not.toContain(secret);
});

test("native notification gate suppresses generation replay and duplicate events", () => {
  const gate = new DesktopNotificationGate();
  const payload = {
    inputId: "input_1",
    callId: "call_1",
    questions: [{ id: "answer", header: "Answer", question: "Continue?", options: [] }],
  };

  gate.observeSidecarState("healthy", 7, 1_000);
  expect(gate.notificationForEvent(event("user_input.requested", payload, "old", 999), 7)).toBeUndefined();
  expect(gate.notificationForEvent(event("user_input.requested", payload, "current", 1_000), 7)).toEqual({
    title: "Chili 需要你的回复",
    body: "有任务在等你回答。",
  });
  expect(gate.notificationForEvent(event("user_input.requested", payload, "current", 1_000), 7)).toBeUndefined();

  // Healthy state refreshes in the same generation must not move the replay
  // watermark past events that are concurrently being streamed.
  gate.observeSidecarState("healthy", 7, 2_000);
  expect(gate.notificationForEvent(event("user_input.requested", payload, "later", 1_001), 7)).toBeDefined();

  gate.observeSidecarState("recovering", 7, 2_100);
  expect(gate.notificationForEvent(event("user_input.requested", payload, "while-down", 2_100), 7)).toBeUndefined();
  gate.observeSidecarState("healthy", 8, 3_000);
  expect(gate.notificationForEvent(event("user_input.requested", payload, "replayed", 2_999), 8)).toBeUndefined();
  expect(gate.notificationForEvent(event("user_input.requested", payload, "new", 3_000), 8)).toBeDefined();
  expect(gate.notificationForEvent(event("user_input.requested", payload, "wrong-generation", 3_001), 7)).toBeUndefined();
});

test("turn boundaries never notify; settled work notifies once after agents and follow-ups finish", () => {
  const timers = fakeTimers();
  const gate = new DesktopNotificationGate(timers);
  const shown: DesktopNotificationContent[] = [];
  const observe = (sessionId: string, status: string, time = 2_000) => {
    const changed = status_(sessionId, status, time);
    expect(gate.notificationForEvent(changed, 1)).toBeUndefined();
    gate.observeWork(changed, 1, (content) => shown.push(content));
  };
  gate.observeSidecarState("healthy", 1, 1_000);
  expect(gate.notificationForEvent(event("turn.completed", { turnId: "turn_1", status: "completed" }, "turn", 2_000), 1)).toBeUndefined();

  observe("root", "running");
  observe("agent_a", "running");
  observe("root", "idle");
  timers.flush();
  expect(shown).toEqual([]);
  observe("agent_a", "idle");
  // The agent's report wakes the parent before the settle delay passes.
  observe("root", "running");
  timers.flush();
  expect(shown).toEqual([]);
  observe("root", "idle");
  expect(timers.pending()).toBe(1);
  expect(timers.lastDelay()).toBe(WORK_SETTLE_DELAY_MS);
  timers.flush();
  expect(shown).toEqual([{ title: "Chili 完成了任务", body: "所有工作都已结束，可以回来查看结果。" }]);

  observe("root", "running");
  observe("root", "failed");
  timers.flush();
  expect(shown.at(-1)?.title).toBe("Chili 的任务没有完成");
});

test("replayed history and unknown sessions update activity without notifying", () => {
  const timers = fakeTimers();
  const gate = new DesktopNotificationGate(timers);
  const shown: DesktopNotificationContent[] = [];
  gate.observeSidecarState("healthy", 3, 5_000);
  gate.observeWork(status_("old", "running", 4_000), 3, (content) => shown.push(content));
  gate.observeWork(status_("old", "idle", 4_500), 3, (content) => shown.push(content));
  gate.observeWork(status_("never_seen_running", "idle", 5_100), 3, (content) => shown.push(content));
  gate.observeWork(status_("live", "running", 4_900), 3, (content) => shown.push(content));
  gate.observeWork(status_("live", "idle", 5_200), 2, (content) => shown.push(content));
  timers.flush();
  expect(shown).toEqual([]);
  gate.observeWork(status_("live", "idle", 5_200), 3, (content) => shown.push(content));
  gate.observeSidecarState("recovering", 3, 5_300);
  timers.flush();
  expect(shown).toEqual([]);
});

function status_(sessionId: string, status: string, time: number): ChiliEvent {
  return { id: `${sessionId}_${status}_${time}`, type: "session.status_changed", time, sessionId, payload: { sessionId, status } } as ChiliEvent;
}

function fakeTimers() {
  const queue = new Map<number, { callback: () => void; delay: number }>();
  let next = 0;
  let delay = 0;
  return {
    set(callback: () => void, delayMs: number) { queue.set(++next, { callback, delay: delayMs }); delay = delayMs; return next; },
    clear(handle: unknown) { queue.delete(handle as number); },
    pending: () => queue.size,
    lastDelay: () => delay,
    flush() { const due = [...queue.values()]; queue.clear(); for (const timer of due) timer.callback(); },
  };
}

function event(
  type: ChiliEvent["type"],
  payload: unknown,
  id = "event_1",
  time = 1,
): ChiliEvent {
  return { id, type, time, sessionId: "session_1", payload } as ChiliEvent;
}
