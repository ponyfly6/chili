import type { ChiliEvent, SessionId } from "@chili/protocol";
import { RuntimeHttpError, type AttachApprovalClientRequest } from "@chili/sdk";

/**
 * Keeps the desktop attached as the interactive approval client of the root
 * conversations it works with (design §6.1). Without an attached client the
 * Host answers request-approval cards with "unavailable" and the call does
 * not run, so a root is attached before the desktop starts or resumes its
 * work, and stays attached while the conversation remains in use.
 */
export interface ApprovalPresenceClient {
  attachApprovalClient?(input: AttachApprovalClientRequest): Promise<void>;
}

export interface DesktopApprovalPresenceOptions {
  /** How long a caller waits for a new attachment before continuing anyway. */
  attachTimeoutMs?: number;
  reconnectDelayMs?: number;
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface PresenceEntry {
  controller: AbortController;
  attached: boolean;
  admissions: number;
  revision: number;
  waiters: Array<(attached: boolean) => void>;
}

/** Status codes that mean this root can never be attached here; stop retrying. */
const PERMANENT_ATTACH_FAILURES = new Set([400, 403, 404, 501]);

export class DesktopApprovalPresence {
  private readonly roots = new Map<string, PresenceEntry>();
  /** Pending cards by approval id → root; a root with one is never evicted (its cards would close unanswered). */
  private readonly pending = new Map<string, string>();
  private owner: ApprovalPresenceClient | undefined;
  private selected: string | undefined;
  private readonly attachTimeoutMs: number;
  private readonly reconnectDelayMs: number;
  private readonly delay: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(options: DesktopApprovalPresenceOptions = {}) {
    this.attachTimeoutMs = Math.max(0, options.attachTimeoutMs ?? 2_000);
    this.reconnectDelayMs = Math.max(0, options.reconnectDelayMs ?? 1_500);
    this.delay = options.delay ?? abortableDelay;
  }

  /**
   * Hold presence for one root through `client`. Resolves `true` once the Host
   * registered it, or `false` when it could not attach in time; never rejects,
   * because a missing client only makes the Host refuse the call.
   */
  ensure(client: ApprovalPresenceClient, rootSessionId: string, wait = true): Promise<boolean> {
    if (typeof client.attachApprovalClient !== "function") return Promise.resolve(false);
    if (this.owner !== client) {
      // A new sidecar client: connections to the previous one are already gone.
      if (this.owner) this.reset();
      this.owner = client;
    }
    let entry = this.roots.get(rootSessionId);
    if (entry) {
      entry.revision++;
    } else {
      entry = { controller: new AbortController(), attached: false, waiters: [], admissions: 0, revision: 0 };
      this.roots.set(rootSessionId, entry);
      void this.hold(client, rootSessionId, entry);
    }
    if (entry.attached || !wait) return Promise.resolve(entry.attached);
    const current = entry;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), this.attachTimeoutMs);
      const finish = (attached: boolean) => {
        clearTimeout(timer);
        const index = current.waiters.indexOf(finish);
        if (index >= 0) current.waiters.splice(index, 1);
        resolve(attached);
      };
      current.waiters.push(finish);
    });
  }

  select(rootSessionId: string | undefined): void {
    this.selected = rootSessionId;
  }

  /** Pin across attach and submission, including slow network calls and concurrent admissions. */
  async withWork<T>(client: ApprovalPresenceClient, root: string, submit: () => Promise<T>): Promise<T> {
    const attachment = this.ensure(client, root);
    const entry = this.roots.get(root);
    if (entry) entry.admissions++;
    try {
      await attachment;
      return await submit();
    } finally {
      if (entry) entry.admissions--;
    }
  }

  /** Tracks decidable cards from the runtime event stream. */
  observe(event: ChiliEvent): void {
    if (event.type === "approval.requested" && event.payload.card && event.payload.revision !== undefined) {
      this.pending.set(String(event.payload.approvalId), String(event.payload.card.rootSessionId));
    } else if (event.type === "approval.resolved") {
      this.pending.delete(String(event.payload.approvalId));
    }
  }

  hasPendingApprovals(rootSessionId: string): boolean {
    for (const root of this.pending.values()) if (root === rootSessionId) return true;
    return false;
  }

  isAttached(rootSessionId: string): boolean {
    return this.roots.get(rootSessionId)?.attached === true;
  }

  heldRoots(): string[] {
    return [...this.roots.keys()];
  }

  /** Stop answering for a root (archived, deleted). Its pending cards then close as unavailable. */
  release(rootSessionId: string): void {
    const entry = this.roots.get(rootSessionId);
    if (!entry) return;
    this.roots.delete(rootSessionId);
    this.stop(entry);
  }

  /** Detach every root, for a workspace switch, sidecar restart or shutdown. */
  reset(): void {
    const entries = [...this.roots.values()];
    this.roots.clear();
    this.pending.clear();
    this.owner = undefined;
    for (const entry of entries) this.stop(entry);
  }

  private stop(entry: PresenceEntry): void {
    entry.attached = false;
    entry.controller.abort();
    for (const waiter of entry.waiters.splice(0)) waiter(false);
  }

  private async hold(client: ApprovalPresenceClient, rootSessionId: string, entry: PresenceEntry): Promise<void> {
    const { signal } = entry.controller;
    while (!signal.aborted) {
      try {
        await client.attachApprovalClient!({ interactive: true,
          rootSessionId: rootSessionId as SessionId,
          kind: "desktop",
          signal,
          checkIdle: () => {
            const eligible = () => !signal.aborted && this.selected !== rootSessionId
              && entry.admissions === 0 && !this.hasPendingApprovals(rootSessionId);
            if (!eligible()) return undefined;
            const revision = entry.revision;
            return () => {
              if (entry.revision === revision && eligible()) this.release(rootSessionId);
            };
          },
          onAttached: () => {
            if (signal.aborted) return;
            entry.attached = true;
            for (const waiter of entry.waiters.splice(0)) waiter(true);
          },
        });
      } catch (error) {
        if (error instanceof RuntimeHttpError && PERMANENT_ATTACH_FAILURES.has(error.status)) {
          if (this.roots.get(rootSessionId) === entry) this.roots.delete(rootSessionId);
          this.stop(entry);
          return;
        }
      }
      entry.attached = false;
      if (signal.aborted) return;
      await this.delay(this.reconnectDelayMs, signal).catch(() => undefined);
    }
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
