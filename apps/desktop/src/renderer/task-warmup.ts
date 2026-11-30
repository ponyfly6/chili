type Read = () => Promise<unknown>;

/**
 * Background reads that prepare a task before it is opened. A task already being read is never
 * read twice, and hovering reads one task at a time: the main process admits only a few requests
 * at once, so a sweep across the list must not crowd out the click that follows it.
 */
export class TaskWarmups {
  private readonly running = new Map<string, Promise<void>>();
  private waiting: { key: string; read: Read } | undefined;

  /** A click: read now, or join the read already in flight for this task. */
  now(key: string, read: Read): Promise<void> {
    const running = this.running.get(key);
    if (running) return running;
    if (this.waiting?.key === key) this.waiting = undefined;
    const task = settle(read).then(() => {
      this.running.delete(key);
      const next = this.running.size === 0 ? this.waiting : undefined;
      if (!next) return;
      this.waiting = undefined;
      void this.now(next.key, next.read);
    });
    this.running.set(key, task);
    return task;
  }

  /** A hover: read once nothing else is being read, keeping only the task hovered last. */
  whenIdle(key: string, read: Read): void {
    this.waiting = undefined;
    if (this.running.has(key)) return;
    if (this.running.size > 0) this.waiting = { key, read };
    else void this.now(key, read);
  }

  /** The pointer left before the task's turn came. */
  forgetWaiting(): void {
    this.waiting = undefined;
  }
}

async function settle(read: Read): Promise<void> {
  try {
    await read();
  } catch {
    // Opening the task reads again and reports the failure there.
  }
}
