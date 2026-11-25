export const RULE_VERSION = "r1";
export const DEFAULT_CLASSIFIER_SETTINGS = Object.freeze({ enabled: false, fastPath: false, threshold: 0.99 });

export interface ClassifierSettings {
  enabled: boolean;
  fastPath: boolean;
  threshold: number;
}

export function validProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Normalize a v2 root-session settings snapshot (including snapshots predating classifier). */
export function readClassifierSettings(settings: { classifier?: Partial<ClassifierSettings> }): ClassifierSettings {
  const config = settings.classifier;
  const threshold = config?.threshold ?? DEFAULT_CLASSIFIER_SETTINGS.threshold;
  if (!validProbability(threshold)) return { ...DEFAULT_CLASSIFIER_SETTINGS };
  return { enabled: config?.enabled === true, fastPath: config?.fastPath === true, threshold };
}

export interface EligibilityInput {
  enabled: boolean;
  profile: "request-approval" | "auto-review" | "full-access";
  disposition: "full_review" | "direct" | "hard_deny" | "unsupported";
  action: { kind: "shell"; sandboxPermissions: "require_escalated" | "use_default" }
    | { kind: "mcp"; approvalMode: "prompt" | "auto" | "approve" }
    | { kind: "other" };
}

export type IneligibleReason = "disabled" | "request-approval" | "full-access" | "direct" | "hard_deny"
  | "unsupported" | "escalated_shell" | "prompt_mode";

export function classifierEligibility(input: EligibilityInput):
  { eligible: true } | { eligible: false; skipReason: IneligibleReason } {
  if (!input.enabled) return { eligible: false, skipReason: "disabled" };
  if (input.profile !== "auto-review") return { eligible: false, skipReason: input.profile };
  if (input.disposition !== "full_review") return { eligible: false, skipReason: input.disposition };
  if (input.action.kind === "shell" && input.action.sandboxPermissions === "require_escalated") {
    return { eligible: false, skipReason: "escalated_shell" };
  }
  if (input.action.kind === "mcp" && input.action.approvalMode === "prompt") {
    return { eligible: false, skipReason: "prompt_mode" };
  }
  if (input.action.kind === "mcp" && input.action.approvalMode === "approve") return { eligible: false, skipReason: "direct" };
  return { eligible: true };
}

/** One instance for the lifetime of a root session, shared with every descendant. */
export class RootCallSequence {
  constructor(private sequence = 0) {
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Invalid root call sequence");
  }
  get current(): number { return this.sequence; }
  next(): number {
    if (this.sequence === Number.MAX_SAFE_INTEGER) throw new Error("Root call sequence exhausted");
    return ++this.sequence;
  }
}

export interface ScoreBinding {
  readonly rootSessionId: string;
  readonly actionKey: string;
  readonly scoredAtCallSeq: number;
  readonly reviewEvidenceVersion: string;
  readonly settingsVersion: number;
  readonly delegationVersion: string;
  readonly authorizationVersion: string;
  readonly ruleVersion: string;
}

export type LiveReviewState = Omit<ScoreBinding, "scoredAtCallSeq"> & { currentSeq: number };
export type InvalidScore = "auth_changed" | "stale";

/** Read live state at each checkpoint. An undefined reason means this score still applies. */
export function revalidateScore(score: ScoreBinding, live: LiveReviewState): InvalidScore | undefined {
  if (!score.rootSessionId || !score.actionKey || score.rootSessionId !== live.rootSessionId || score.actionKey !== live.actionKey ||
      score.ruleVersion !== live.ruleVersion || score.ruleVersion !== RULE_VERSION ||
      !Number.isSafeInteger(live.currentSeq) || !Number.isSafeInteger(score.scoredAtCallSeq) ||
      score.scoredAtCallSeq < 0 || live.currentSeq < score.scoredAtCallSeq ||
      live.currentSeq - score.scoredAtCallSeq > 2) return "stale";
  if (!score.reviewEvidenceVersion || !score.delegationVersion || !score.authorizationVersion ||
      !Number.isSafeInteger(score.settingsVersion) || score.settingsVersion < 0 ||
      score.reviewEvidenceVersion !== live.reviewEvidenceVersion || score.settingsVersion !== live.settingsVersion ||
      score.delegationVersion !== live.delegationVersion || score.authorizationVersion !== live.authorizationVersion) {
    return "auth_changed";
  }
}

export type ClassifierMode = "shadow" | "fast";
export type Cost = number | "unknown";
export interface ClassifierMetadata {
  mode: ClassifierMode;
  outcome: "low" | "review" | "error" | "timeout" | "skipped";
  probability?: number;
  threshold: number;
  ruleVersion: string;
  latencyMs: number;
  inputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: Cost;
  fastPathTaken: boolean;
  skipReason?: IneligibleReason | InvalidScore | "no_key" | "input_too_large" | "incomplete_evidence" | "capacity" | "cancelled";
}

export interface ReviewerMetadata {
  decision: "allow" | "deny";
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: Cost;
}
export interface ReviewMetadata {
  classifierEligible?: boolean;
  classifier?: ClassifierMetadata;
  reviewer?: ReviewerMetadata;
}
