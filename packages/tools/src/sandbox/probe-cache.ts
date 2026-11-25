import type { SandboxCapabilities } from "./contract.js";

/**
 * Capability results keyed by backend implementation version and OS build
 * (design §8.2). Concurrent probes for one key share a single run.
 */
export interface SandboxProbeCache {
  get(key: string): SandboxCapabilities | undefined;
  set(key: string, capabilities: SandboxCapabilities): void;
}

export function createMemoryProbeCache(): SandboxProbeCache {
  const entries = new Map<string, SandboxCapabilities>();
  return {
    get: (key) => entries.get(key),
    set: (key, capabilities) => { entries.set(key, capabilities); },
  };
}

const inflight = new WeakMap<SandboxProbeCache, Map<string, Promise<SandboxCapabilities>>>();

export async function cachedProbe(
  cache: SandboxProbeCache,
  key: string,
  run: () => Promise<SandboxCapabilities>,
): Promise<SandboxCapabilities> {
  const hit = cache.get(key);
  if (hit) return hit;
  let running = inflight.get(cache);
  if (!running) inflight.set(cache, running = new Map());
  const pending = running.get(key);
  if (pending) return pending;
  const promise = run().then((capabilities) => {
    // Failed or timed-out probes are not cached; the next call retries.
    if (capabilities.available) cache.set(key, capabilities);
    return capabilities;
  }).finally(() => running.delete(key));
  running.set(key, promise);
  return promise;
}
