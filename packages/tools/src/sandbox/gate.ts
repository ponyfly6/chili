/**
 * Second enablement gate (design §11 "启用要过两道门", §8 probes).
 *
 * On the user's machine every backend runs a time-limited functional probe of
 * the real launcher, on the volume that holds the actual workspace, with a
 * positive and a negative case per feature. The result is judged by one rule
 * shared by all platforms:
 *
 * - REQUIRED features must be `supported`. Any other status (`partial`,
 *   `unsupported`, `unknown`) or a probe that does not finish within its
 *   deadline makes restricted Bash unavailable (`available: false`); Chili
 *   never falls back to running on the host.
 * - OPTIONAL features only gate their own targets. When one is `partial` or
 *   `unsupported`, a request for that target is refused as
 *   `unsupported_target` before any card or review
 *   (execution-plan/assess.ts `unsupportedTarget`); everything else stays
 *   available. `partial` is only honoured where assess.ts documents it (LAN
 *   TCP connect through the managed proxy).
 *
 * `runtimeHardlinkBlock` is required as well: design §4.2 disables restricted
 * Bash when new aliases cannot be controlled at run time.
 */
import type { SandboxBackendId, SandboxCapabilities, SandboxFeatureStatus } from "./contract.js";

type Feature = keyof SandboxCapabilities["features"];

export const REQUIRED_SANDBOX_FEATURES = Object.freeze([
  "readAll",
  "writeRoots",
  "protectedObjects",
  "hardlinkPrescan",
  "runtimeHardlinkBlock",
  "offlineByDefault",
  "loopbackConnect",
  "processTree",
] as const satisfies readonly Feature[]);

export const OPTIONAL_SANDBOX_FEATURES = Object.freeze([
  "loopbackListen",
  "loopbackUdp",
  "unixSocketPath",
  "lan",
  "internetViaProxy",
] as const satisfies readonly Feature[]);

/** Upper bound for one functional probe (all launches, listeners and the reclaim check). */
export const SANDBOX_PROBE_DEADLINE_MS = 45_000;

/** Required features that are not `supported`, as `feature=status`. */
export function blockingSandboxFeatures(features: SandboxCapabilities["features"]): string[] {
  return REQUIRED_SANDBOX_FEATURES
    .filter((feature) => features[feature] !== "supported")
    .map((feature) => `${feature}=${features[feature] ?? "unknown"}`);
}

/**
 * Applies the required/optional rule to a probe result: a backend may report
 * itself available only when every required feature is `supported`.
 */
export function applySandboxEnablementRule(capabilities: SandboxCapabilities): SandboxCapabilities {
  const blocking = blockingSandboxFeatures(capabilities.features);
  if (blocking.length === 0) {
    if (capabilities.available) return capabilities;
    return { ...capabilities, disabledReason: capabilities.disabledReason ?? `${capabilities.backend} reported itself unavailable` };
  }
  const reason = `required sandbox features are not supported: ${blocking.join(", ")}`;
  return {
    ...capabilities,
    available: false,
    disabledReason: capabilities.disabledReason ? `${reason} (${capabilities.disabledReason})` : reason,
  };
}

export function unknownSandboxFeatures(): SandboxCapabilities["features"] {
  const status: SandboxFeatureStatus = "unknown";
  return {
    readAll: status, writeRoots: status, protectedObjects: status, hardlinkPrescan: status, runtimeHardlinkBlock: status,
    offlineByDefault: status, loopbackConnect: status, loopbackListen: status, loopbackUdp: status, unixSocketPath: status,
    lan: status, internetViaProxy: status, processTree: status,
  };
}

/** Thrown inside a probe that ran past its deadline (the caller reports `available: false`). */
export class SandboxProbeTimeoutError extends Error {
  override readonly name = "SandboxProbeTimeoutError";
}

/**
 * Runs `probe` with a hard deadline. A probe that does not settle in time is
 * aborted through `signal` and reported unavailable; `partial`, `unknown` and
 * timeouts never enable restricted Bash.
 */
export async function withSandboxProbeDeadline(
  backend: SandboxBackendId,
  version: string,
  timeoutMs: number,
  outer: AbortSignal | undefined,
  probe: (signal: AbortSignal) => Promise<SandboxCapabilities>,
): Promise<SandboxCapabilities> {
  const controller = new AbortController();
  const abort = (): void => controller.abort(outer?.reason);
  outer?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe(controller.signal),
      new Promise<SandboxCapabilities>((resolve) => {
        timer = setTimeout(() => {
          controller.abort(new SandboxProbeTimeoutError(`the sandbox probe did not finish within ${timeoutMs} ms`));
          resolve({
            backend, version, available: false,
            disabledReason: `The ${backend} sandbox probe did not finish within ${Math.round(timeoutMs / 1000)} s; restricted Bash stays off.`,
            features: unknownSandboxFeatures(),
          });
        }, timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    outer?.removeEventListener("abort", abort);
  }
}
