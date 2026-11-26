/**
 * Shared shapes of the sandbox conformance suite (design §11).
 *
 * One table of cases runs unchanged on every platform. Each case is made of
 * named checks; a check either passes, fails, does not apply on this host, or
 * proves that the backend refuses an optional target as `unsupported_target`
 * without showing a card (for example loopback listen and UDP on macOS).
 */
import type { SandboxCapabilities } from "@chili/tools";

export type ConformanceStatus = "pass" | "fail" | "not_applicable" | "unsupported_target";

export type CaseId =
  | "F1" | "F2" | "F3" | "F4"
  | "G1" | "G2" | "G3"
  | "N1" | "N2" | "N3" | "N4"
  | "P1" | "P2"
  | "A1" | "A2" | "A3" | "A4" | "A5"
  | "H1" | "M1" | "C1" | "C2" | "S1";

export interface CheckOutcome {
  name: string;
  status: ConformanceStatus;
  /** Failure message, or why the check does not apply / which target is unsupported. */
  detail?: string;
  /** Short observations that back the verdict (file IDs, connection counts, PIDs). */
  evidence: string[];
  durationMs: number;
}

export interface CaseOutcome {
  id: CaseId;
  title: string;
  status: ConformanceStatus;
  reason?: string;
  checks: CheckOutcome[];
  durationMs: number;
}

export interface PlatformSummary {
  platform: NodeJS.Platform;
  arch: string;
  osRelease: string;
  osVersion: string;
  bun: string;
  /** Backend the default Host selects on this platform, if any. */
  backend: string;
  capabilities?: SandboxCapabilities;
}

/** Second enablement gate (design §11): the functional probe on the real workspace volume. */
export interface EnablementGate {
  workspaceRoot: string;
  probedVolume?: string;
  available: boolean;
  disabledReason?: string;
  required: Record<string, string>;
  optional: Record<string, string>;
  durationMs: number;
}

export interface ConformanceReport {
  suite: "chili-sandbox-conformance";
  generatedAt: string;
  platform: PlatformSummary;
  gate?: EnablementGate;
  cases: CaseOutcome[];
  totals: Record<ConformanceStatus, number>;
}
