export interface ClassifierClock {
  now(): number;
  /** Returns a function that clears the scheduled callback. */
  schedule(callback: () => void, ms: number): () => void;
}

export const systemClock: ClassifierClock = {
  now: () => performance.now(),
  schedule(callback, ms) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

/** Covers body consumption and adapters that ignore abort. No provider exception escapes. */
export async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, parent: AbortSignal,
  clock: ClassifierClock): Promise<{ value: T } | { failure: "timeout" | "cancelled" | "error" }> {
  if (parent.aborted) return { failure: "cancelled" };
  const child = new AbortController();
  let stop!: (failure: "timeout" | "cancelled") => void;
  const stopped = new Promise<{ failure: "timeout" | "cancelled" }>((resolve) => {
    stop = (failure) => { resolve({ failure }); child.abort(); };
  });
  const cancel = () => stop("cancelled");
  parent.addEventListener("abort", cancel, { once: true });
  const clear = clock.schedule(() => stop("timeout"), 6000);
  try {
    return await Promise.race([stopped, run(child.signal).then(value => ({ value }))]);
  } catch {
    return { failure: "error" };
  } finally {
    clear();
    parent.removeEventListener("abort", cancel);
    child.abort();
  }
}
