import { statSync } from "node:fs";
import { sandboxFeatureRequirements, type SandboxBackend, type SandboxCapabilities } from "@chili/tools";
import type { EnablementGate } from "./types.js";

/**
 * Second gate as the Host runs it: the platform backend probed for a real
 * workspace (functional file cases on that workspace's volume, write-root
 * preconditions), judged by the shared required/optional rule.
 */
export async function evaluateEnablementGate(backend: SandboxBackend, workspaceRoot: string): Promise<{ capabilities: SandboxCapabilities; report: EnablementGate }> {
  const started = Date.now();
  const capabilities = await backend.probe({ workspaceRoot, writeRoots: [{ path: workspaceRoot, kind: "tree", origin: "workspace" }] });
  const pick = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, capabilities.features[key as keyof SandboxCapabilities["features"]] ?? "unsupported"]));
  const { required, optional } = sandboxFeatureRequirements(backend.id);
  let probedVolume: string | undefined;
  try { probedVolume = `dev ${statSync(workspaceRoot).dev}`; } catch { /* reported as unknown */ }
  return {
    capabilities,
    report: {
      workspaceRoot,
      ...(probedVolume ? { probedVolume } : {}),
      available: capabilities.available,
      ...(capabilities.disabledReason ? { disabledReason: capabilities.disabledReason } : {}),
      required: pick(required),
      optional: pick(optional),
      durationMs: Date.now() - started,
    },
  };
}
