import type { ConversationPage, HistoryMessage } from "@chili/protocol";

export interface MessageHistoryState { messages: HistoryMessage[]; before?: string | undefined; hasPage: boolean; loading: boolean; error?: string | undefined; }

export function initialHistoryState(known?: RememberedHistory): MessageHistoryState {
  return { messages: known?.messages ?? [], before: known?.before, hasPage: known !== undefined, loading: false };
}
/** Durable page order wins over timestamps. Refreshes bridge new pages before publishing. */
export class MessageHistory {
  state: MessageHistoryState;
  private disposed = false;
  private refreshRequested = false;
  /** `initial` is a remembered history to refresh from, so a reopened task does not start empty. */
  constructor(private readonly read: (before?: string, through?: string) => Promise<ConversationPage>, private readonly changed: (state: MessageHistoryState) => void,
    initial?: RememberedHistory) {
    this.state = initialHistoryState(initial);
  }
  dispose(): void { this.disposed = true; }
  async refresh(): Promise<void> {
    this.refreshRequested = true;
    if (this.state.loading || this.disposed) return;
    do {
      this.refreshRequested = false;
      this.publish({ ...this.state, loading: true, error: undefined });
      try {
        let page = await this.read();
        let recent = page.messages;
        const existing = this.state.messages;
        const known = new Set(existing.map((message) => message.id));
        const cursors = new Set<string>();
        while (existing.length && !recent.some((message) => known.has(message.id)) && page.nextBeforeMessageId) {
          if (this.disposed) return;
          if (cursors.has(page.nextBeforeMessageId)) throw new Error("历史分页游标没有前进");
          cursors.add(page.nextBeforeMessageId);
          page = await this.read(page.nextBeforeMessageId);
          recent = [...page.messages, ...recent];
        }
        const overlap = existing.findIndex((message) => recent.some((item) => item.id === message.id));
        const prefix = overlap >= 0 ? existing.slice(0, overlap) : [];
        this.publish({ messages: unique([...prefix, ...recent]), before: overlap >= 0 ? this.state.before : page.nextBeforeMessageId, hasPage: true, loading: false });
      } catch (error) { this.fail(error); }
    } while (this.refreshRequested && !this.disposed);
  }
  async older(): Promise<void> {
    const before = this.state.before;
    if (!before || this.state.loading || this.disposed) return;
    this.publish({ ...this.state, loading: true, error: undefined });
    try {
      const page = await this.read(before);
      if (page.nextBeforeMessageId === before) throw new Error("历史分页游标没有前进");
      this.publish({ messages: unique([...page.messages, ...this.state.messages]), before: page.nextBeforeMessageId, hasPage: true, loading: false });
    } catch (error) { this.fail(error); }
    if (this.refreshRequested) await this.refresh();
  }
  /** Loads every older message back to the task containing `messageId`, contiguous with what is loaded. */
  async through(messageId: string): Promise<void> {
    for (let pages = 0; pages < 20; pages += 1) {
      const before = this.state.before;
      if (this.state.messages.some((message) => message.id === messageId) || !before || this.state.loading || this.disposed) return;
      this.publish({ ...this.state, loading: true, error: undefined });
      try {
        const page = await this.read(before, messageId);
        if (page.nextBeforeMessageId === before) throw new Error("历史分页游标没有前进");
        this.publish({ messages: unique([...page.messages, ...this.state.messages]), before: page.nextBeforeMessageId, hasPage: true, loading: false });
      } catch (error) {
        this.fail(error);
        return;
      } finally {
        if (this.refreshRequested && !this.state.loading) await this.refresh();
      }
    }
  }
  /** Shows a history read elsewhere (a prefetch) if nothing is shown yet. */
  adopt(known: RememberedHistory): void {
    if (!this.state.hasPage) this.publish({ ...this.state, messages: known.messages, before: known.before, hasPage: true });
  }
  private fail(error: unknown): void { this.publish({ ...this.state, loading: false, error: error instanceof Error ? error.message : "历史读取失败，请重试。" }); }
  private publish(state: MessageHistoryState): void { if (!this.disposed) { this.state = state; this.changed(state); } }
}
function unique(messages: HistoryMessage[]): HistoryMessage[] {
  const rows = new Map<string, HistoryMessage>();
  for (const message of messages) rows.set(message.id, message);
  return [...rows.values()];
}

export interface RememberedHistory { messages: HistoryMessage[]; before?: string | undefined; at: number; }

/**
 * The last history each conversation showed. Reopening a task paints these messages in the
 * first frame, and the timeline refreshes them, instead of flashing an empty conversation.
 */
const REMEMBERED_HISTORIES = 12;
const remembered = new Map<string, RememberedHistory>();
const prefetching = new Map<string, Promise<void>>();

export function historyKey(scope: string | undefined, sessionId: string, targetSessionId?: string): string {
  return JSON.stringify([scope ?? "", sessionId, targetSessionId ?? ""]);
}

export function rememberedHistory(key: string): RememberedHistory | undefined {
  return remembered.get(key);
}

export function rememberHistory(key: string, state: Pick<MessageHistoryState, "messages" | "before">, at = Date.now()): void {
  remembered.delete(key);
  remembered.set(key, { messages: state.messages, before: state.before, at });
  if (remembered.size > REMEMBERED_HISTORIES) remembered.delete(remembered.keys().next().value!);
}

/** A prefetch still in flight for this conversation, which opening it can wait for instead of reading again. */
export function pendingHistory(key: string): Promise<void> | undefined {
  return prefetching.get(key);
}

/** Reads a task's latest page ahead of opening it (for example while its row is hovered). */
export function prefetchHistory(key: string, read: () => Promise<ConversationPage>, maxAgeMs = 3_000, now = Date.now): Promise<void> {
  const known = remembered.get(key);
  const pending = prefetching.get(key);
  if (pending) return pending;
  if (known && now() - known.at < maxAgeMs) return Promise.resolve();
  const run = fetchInto(key, read, now).finally(() => prefetching.delete(key));
  prefetching.set(key, run);
  return run;
}

async function fetchInto(key: string, read: () => Promise<ConversationPage>, now: () => number): Promise<void> {
  const current = remembered.get(key);
  try {
    const page = await read();
    // A mounted conversation may have saved newer messages while this hover read was pending.
    if (remembered.get(key) !== current) return;
    const overlap = current ? current.messages.findIndex((message) => page.messages.some((item) => item.id === message.id)) : -1;
    rememberHistory(key, overlap >= 0
      ? { messages: unique([...current!.messages.slice(0, overlap), ...page.messages]), before: current!.before }
      : { messages: page.messages, before: page.nextBeforeMessageId }, now());
  } catch {
    // Opening the task reads it again and reports failures there.
  }
}

/** Test hook. */
export function forgetHistories(): void { remembered.clear(); prefetching.clear(); }
