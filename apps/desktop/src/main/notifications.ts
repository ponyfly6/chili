import type { ChiliEvent, RuntimeSessionStatus } from "@chili/protocol";
import type { SidecarPhase } from "../shared/contracts.js";

export interface DesktopNotificationContent {
  title: string;
  body: string;
}

export interface NotificationTimers {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

const MAX_SEEN_NOTIFICATION_EVENT_IDS = 4_096;
/** Turn boundaries, queued follow-ups, and agents waking their parent restart work within this window. */
export const WORK_SETTLE_DELAY_MS = 1_500;
const ACTIVE_STATUSES = new Set<RuntimeSessionStatus>(["running", "waiting_for_approval", "cancelling"]);

const defaultTimers: NotificationTimers = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Suppresses historical SSE replay across sidecar generations and duplicate
 * notification-worthy events within one desktop lifetime, and reports a
 * project's work once every session in it, including delegated agents, has
 * settled.
 */
export class DesktopNotificationGate {
  private activeGeneration: number | undefined;
  private notBefore = Number.POSITIVE_INFINITY;
  private readonly seenEventIds = new Set<string>();
  private readonly running = new Set<string>();
  private lastSettled: RuntimeSessionStatus = "idle";
  private settleTimer: unknown;

  constructor(private readonly timers: NotificationTimers = defaultTimers) {}

  observeSidecarState(
    phase: SidecarPhase,
    generation: number,
    now = Date.now(),
  ): void {
    if (phase !== "healthy") {
      if (this.activeGeneration === generation) {
        this.activeGeneration = undefined;
        this.running.clear();
        this.cancelSettle();
      }
      return;
    }
    if (this.activeGeneration === generation) return;
    this.activeGeneration = generation;
    this.notBefore = now;
    this.running.clear();
    this.cancelSettle();
  }

  /** Notifications that must reach the person right away, such as a blocking question. */
  notificationForEvent(event: ChiliEvent, generation: number): DesktopNotificationContent | undefined {
    if (!this.isLive(event, generation) || this.seenEventIds.has(event.id)) return undefined;
    const content = desktopNotificationForEvent(event);
    if (!content) return undefined;
    this.seenEventIds.add(event.id);
    if (this.seenEventIds.size > MAX_SEEN_NOTIFICATION_EVENT_IDS) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest !== undefined) this.seenEventIds.delete(oldest);
    }
    return content;
  }

  /**
   * Track session activity and call `notify` once the whole project's work has
   * stayed settled for a moment. Replayed history updates the activity set but
   * never notifies.
   */
  observeWork(event: ChiliEvent, generation: number, notify: (content: DesktopNotificationContent) => void): void {
    if (generation !== this.activeGeneration || event.type !== "session.status_changed" || !event.sessionId) return;
    const sessionId = String(event.sessionId);
    const status = event.payload.status;
    if (ACTIVE_STATUSES.has(status)) {
      this.running.add(sessionId);
      this.cancelSettle();
      return;
    }
    if (!this.running.delete(sessionId)) return;
    this.lastSettled = status;
    if (this.running.size > 0 || !this.isLive(event, generation)) return;
    this.cancelSettle();
    this.settleTimer = this.timers.set(() => {
      this.settleTimer = undefined;
      if (this.running.size === 0 && this.activeGeneration === generation) notify(workSettledNotification(this.lastSettled));
    }, WORK_SETTLE_DELAY_MS);
  }

  private isLive(event: ChiliEvent, generation: number): boolean {
    return generation === this.activeGeneration && Number.isFinite(event.time) && event.time >= this.notBefore;
  }

  private cancelSettle(): void {
    if (this.settleTimer === undefined) return;
    this.timers.clear(this.settleTimer);
    this.settleTimer = undefined;
  }
}

/** Keep untrusted runtime content out of the OS notification surface. */
export function desktopNotificationForEvent(event: ChiliEvent): DesktopNotificationContent | undefined {
  if (event.type === "user_input.requested") {
    return { title: "Chili 需要你的回复", body: "有任务在等你回答。" };
  }
  // Only decidable human cards; the action text itself never reaches the OS surface.
  if (event.type === "approval.requested" && event.payload.card && event.payload.revision !== undefined) {
    return { title: "Chili 需要你的批准", body: "有操作在等你批准。" };
  }
  return undefined;
}

export function workSettledNotification(status: RuntimeSessionStatus): DesktopNotificationContent {
  if (status === "failed") return { title: "Chili 的任务没有完成", body: "处理中断了，可以回来查看原因。" };
  if (status === "cancelled") return { title: "Chili 已停止", body: "当前任务已停止。" };
  return { title: "Chili 完成了任务", body: "所有工作都已结束，可以回来查看结果。" };
}
