import { useEffect, useSyncExternalStore } from "react";

/** A module loaded on first use and shared by every component afterwards. */
export interface LazyModule<T> {
  get(): T | undefined;
  load(): Promise<T>;
  subscribe(listener: () => void): () => void;
}

export function lazyModule<T>(loader: () => Promise<T>): LazyModule<T> {
  let value: T | undefined;
  let pending: Promise<T> | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    load() {
      pending ??= loader().then((loaded) => {
        value = loaded;
        for (const listener of listeners) listener();
        return loaded;
      }, (error: unknown) => {
        // A failed chunk load may succeed later (e.g. after reconnecting).
        pending = undefined;
        throw error;
      });
      return pending;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** The loaded module, or undefined while it loads; renders fall back meanwhile. */
export function useLazyModule<T>(module: LazyModule<T>, enabled = true): T | undefined {
  const value = useSyncExternalStore(module.subscribe, module.get, module.get);
  useEffect(() => {
    if (enabled && value === undefined) module.load().catch(() => undefined);
  }, [enabled, module, value]);
  return value;
}
