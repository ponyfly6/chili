import type { SandboxCapabilities, SandboxFeatureStatus } from "../contract.js";

/**
 * The fail-closed probe report printed by `chili-windows-helper probe --json` (design §8, §8.4).
 * `partial`, `unknown`, a timeout or any malformed report can never enable restricted Bash.
 */

export const WINDOWS_HELPER_PROBE_SCHEMA = "chili.windows-helper.probe/v1";

export type WindowsHelperFeature =
  | keyof SandboxCapabilities["features"]
  | "wslLaunchBlock"
  | "namedPipeIsolation";

export const WINDOWS_HELPER_FEATURES: readonly WindowsHelperFeature[] = [
  "readAll",
  "writeRoots",
  "protectedObjects",
  "hardlinkPrescan",
  "runtimeHardlinkBlock",
  "offlineByDefault",
  "loopbackConnect",
  "loopbackListen",
  "unixSocketPath",
  "lan",
  "internetViaProxy",
  "processTree",
  "wslLaunchBlock",
  "namedPipeIsolation",
];

/** Restricted Bash stays disabled unless every one of these is `supported`. */
export const WINDOWS_MANDATORY_FEATURES: readonly WindowsHelperFeature[] = [
  "readAll",
  "writeRoots",
  "protectedObjects",
  "hardlinkPrescan",
  "runtimeHardlinkBlock",
  "offlineByDefault",
  "processTree",
  "wslLaunchBlock",
];

export type WindowsHelperCheckStatus = "pass" | "fail" | "partial" | "unknown" | "skipped" | "error";

export interface WindowsHelperCheck {
  id: string;
  status: WindowsHelperCheckStatus;
  summary: string;
}

export interface WindowsHelperProbeReport {
  schema: typeof WINDOWS_HELPER_PROBE_SCHEMA;
  helperVersion: string;
  osBuild: string;
  available: boolean;
  disabledReason?: string;
  features: Record<WindowsHelperFeature, SandboxFeatureStatus>;
  checks: WindowsHelperCheck[];
}

export type WindowsHelperProbeParse =
  | { ok: true; report: WindowsHelperProbeReport }
  | { ok: false; reason: string };

const FEATURE_STATUSES = new Set<SandboxFeatureStatus>(["supported", "partial", "unsupported", "unknown"]);
const CHECK_STATUSES = new Set<WindowsHelperCheckStatus>(["pass", "fail", "partial", "unknown", "skipped", "error"]);
const MAX_PROBE_BYTES = 1024 * 1024;
const MAX_TEXT = 500;

export function parseWindowsHelperProbe(stdout: string): WindowsHelperProbeParse {
  if (stdout.length > MAX_PROBE_BYTES) return { ok: false, reason: "probe output exceeds 1 MiB" };
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    return { ok: false, reason: `probe output is not JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  if (!isRecord(value)) return { ok: false, reason: "probe output is not a JSON object" };
  if (value.schema !== WINDOWS_HELPER_PROBE_SCHEMA) {
    return { ok: false, reason: `unexpected probe schema ${JSON.stringify(value.schema ?? null).slice(0, 80)}` };
  }
  if (typeof value.helperVersion !== "string" || value.helperVersion.trim().length === 0) {
    return { ok: false, reason: "probe report has no helperVersion" };
  }
  if (typeof value.osBuild !== "string") return { ok: false, reason: "probe report has no osBuild" };
  if (typeof value.available !== "boolean") return { ok: false, reason: "probe report has no boolean available" };
  if (value.features !== undefined && !isRecord(value.features)) return { ok: false, reason: "probe report features is not an object" };

  const rawFeatures = isRecord(value.features) ? value.features : {};
  const features = {} as Record<WindowsHelperFeature, SandboxFeatureStatus>;
  for (const feature of WINDOWS_HELPER_FEATURES) {
    const status = rawFeatures[feature];
    features[feature] = typeof status === "string" && FEATURE_STATUSES.has(status as SandboxFeatureStatus)
      ? status as SandboxFeatureStatus
      : "unknown";
  }

  const checks: WindowsHelperCheck[] = [];
  if (Array.isArray(value.checks)) {
    for (const entry of value.checks.slice(0, 200)) {
      if (!isRecord(entry) || typeof entry.id !== "string") continue;
      const status = typeof entry.status === "string" && CHECK_STATUSES.has(entry.status as WindowsHelperCheckStatus)
        ? entry.status as WindowsHelperCheckStatus
        : "unknown";
      checks.push({ id: boundedText(entry.id, 100), status, summary: typeof entry.summary === "string" ? boundedText(entry.summary, MAX_TEXT) : "" });
    }
  }

  return {
    ok: true,
    report: {
      schema: WINDOWS_HELPER_PROBE_SCHEMA,
      helperVersion: boundedText(value.helperVersion, 100),
      osBuild: boundedText(value.osBuild, 100),
      available: value.available,
      ...(typeof value.disabledReason === "string" && value.disabledReason.trim()
        ? { disabledReason: boundedText(value.disabledReason, MAX_TEXT) }
        : {}),
      features,
      checks,
    },
  };
}

/** Maps a parsed report onto the shared contract; only an all-`supported` mandatory set enables. */
export function capabilitiesFromWindowsProbe(report: WindowsHelperProbeReport): SandboxCapabilities {
  const blocking = WINDOWS_MANDATORY_FEATURES.filter((feature) => report.features[feature] !== "supported");
  const reasons: string[] = [];
  if (!report.available) reasons.push(report.disabledReason ?? "the helper reported itself unavailable");
  if (blocking.length > 0) {
    reasons.push(`mandatory features not supported: ${blocking.map((feature) => `${feature}=${report.features[feature]}`).join(", ")}`);
  }
  const available = reasons.length === 0;
  return {
    backend: "windows-helper",
    version: `windows-helper/${report.helperVersion}; os ${report.osBuild || "unknown"}`,
    available,
    ...(available ? {} : { disabledReason: reasons.join("; ") }),
    features: {
      readAll: report.features.readAll,
      writeRoots: report.features.writeRoots,
      protectedObjects: report.features.protectedObjects,
      hardlinkPrescan: report.features.hardlinkPrescan,
      runtimeHardlinkBlock: report.features.runtimeHardlinkBlock,
      offlineByDefault: report.features.offlineByDefault,
      loopbackConnect: report.features.loopbackConnect,
      loopbackListen: report.features.loopbackListen,
      unixSocketPath: report.features.unixSocketPath,
      lan: report.features.lan,
      internetViaProxy: report.features.internetViaProxy,
      processTree: report.features.processTree,
    },
  };
}

/** Capabilities for a backend that cannot run at all; every feature carries the same status. */
export function unavailableWindowsCapabilities(
  disabledReason: string,
  status: SandboxFeatureStatus = "unknown",
  version = "windows-helper/unavailable",
): SandboxCapabilities {
  return {
    backend: "windows-helper",
    version,
    available: false,
    disabledReason,
    features: {
      readAll: status,
      writeRoots: status,
      protectedObjects: status,
      hardlinkPrescan: status,
      runtimeHardlinkBlock: status,
      offlineByDefault: status,
      loopbackConnect: status,
      loopbackListen: status,
      unixSocketPath: status,
      lan: status,
      internetViaProxy: status,
      processTree: status,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: string, max: number): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}
