import { bounded, systemClock, type ClassifierClock } from "./deadline.js";
import type { Classification } from "./decisions.js";
import { classifierEligibility, DEFAULT_CLASSIFIER_SETTINGS, RULE_VERSION, revalidateScore, validProbability,
  type ClassifierMetadata, type ClassifierMode, type EligibilityInput, type LiveReviewState, type ReviewMetadata,
  type ReviewerMetadata, type ScoreBinding } from "./policy.js";

type FullDecision = Omit<ReviewerMetadata, "latencyMs">;
export type ReviewWinner<T extends FullDecision> =
  | { source: "model"; decision: T["decision"]; fullResult: T; breaker: "full_review" }
  | { source: "classifier"; decision: "allow"; binding: ScoreBinding; breaker: "ignore" };

const maxConcurrent = 16;
let outstanding = 0;

/** Both producers are side-effect free w.r.t. approval publication, execution and breakers. */
export function reviewWithClassifier<T extends FullDecision>(options: {
  eligibility: EligibilityInput;
  mode: ClassifierMode;
  threshold?: number;
  parentSignal: AbortSignal;
  fullReview(signal: AbortSignal): Promise<T>;
  classify(signal: AbortSignal): Promise<Classification>;
  revalidate(): LiveReviewState | Promise<LiveReviewState>;
  record?(patch: ReviewMetadata): void | Promise<void>;
  clock?: ClassifierClock;
}): Promise<ReviewWinner<T>> {
  const { parentSignal, mode } = options;
  // The execution gate owns direct, human and prohibited routes. A caller cannot
  // accidentally turn any of them into a model approval by invoking this arbiter.
  if (options.eligibility.profile !== "auto-review" || options.eligibility.disposition !== "full_review" ||
      (options.eligibility.action.kind === "mcp" && options.eligibility.action.approvalMode === "approve")) {
    return Promise.reject(new Error("Classifier arbitration requires a full model review route"));
  }
  const threshold = options.threshold ?? DEFAULT_CLASSIFIER_SETTINGS.threshold;
  const clock = options.clock ?? systemClock;
  const start = clock.now();
  const reviewer = new AbortController();
  const classifier = new AbortController();
  const eligibility = classifierEligibility(options.eligibility);
  const latency = () => Math.max(0, clock.now() - start);
  const record = (patch: ReviewMetadata) => {
    // Persistence is observational. The Host queues patches by session and call ID.
    try { void Promise.resolve(options.record?.(patch)).catch(() => {}); } catch { /* observational */ }
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let classDone = false;
    const cleanup = () => {
      if (settled && classDone) parentSignal.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      if (!settled) { settled = true; reject(parentSignal.reason ?? new DOMException("Review cancelled", "AbortError")); }
      reviewer.abort();
      classifier.abort();
      cleanup();
    };
    if (parentSignal.aborted) { cancel(); return; }
    parentSignal.addEventListener("abort", cancel, { once: true });
    record({ classifierEligible: eligibility.eligible });
    if (settled) { classDone = true; cleanup(); return; }

    const finishFull = (result: T) => {
      if (settled) return;
      if (result.decision !== "allow" && result.decision !== "deny") return failFull(new Error("Invalid full review decision"));
      settled = true;
      const { decision, inputTokens, outputTokens, costUsd = "unknown" } = result;
      if (mode === "fast") classifier.abort();
      record({ reviewer: { decision, latencyMs: latency(), costUsd, ...(inputTokens !== undefined && { inputTokens }),
        ...(outputTokens !== undefined && { outputTokens }) } });
      resolve({ source: "model", decision, fullResult: result, breaker: "full_review" });
      cleanup();
    };
    const failFull = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (mode === "fast") classifier.abort();
      reject(error);
      cleanup();
    };
    // Attach completion handlers directly, including a synchronous reviewer failure.
    try { void options.fullReview(reviewer.signal).then(finishFull, failFull).catch(failFull); }
    catch (error) { failFull(error); }

    const base: ClassifierMetadata = { purpose: "classify", mode, threshold, ruleVersion: RULE_VERSION, outcome: "error",
      latencyMs: 0, costUsd: "unknown", fastPathTaken: false };
    if (!eligibility.eligible || outstanding >= maxConcurrent || !validProbability(threshold)) {
      classDone = true;
      record({ classifier: { ...base, outcome: "skipped", ...(!eligibility.eligible ? { skipReason: eligibility.skipReason }
        : outstanding >= maxConcurrent ? { skipReason: "capacity" as const } : {}) } });
      cleanup();
      return;
    }

    async function measure(signal: AbortSignal): Promise<ClassifierMetadata> {
      const sample = await options.classify(signal);
      const { costUsd, inputTokens, cachedTokens, cacheWriteTokens } = sample;
      const meta = { ...base, costUsd, latencyMs: latency(), ...(inputTokens !== undefined && { inputTokens }),
        ...(cachedTokens !== undefined && { cachedTokens }), ...(cacheWriteTokens !== undefined && { cacheWriteTokens }) };
      if (sample.result === "review") return { ...meta, outcome: sample.outcome,
        ...(sample.skipReason && { skipReason: sample.skipReason }) };
      if (!validProbability(sample.probability)) return meta;
      meta.probability = sample.probability;
      if (sample.probability < threshold) return { ...meta, outcome: "review" };
      if (mode !== "fast") return { ...meta, outcome: "low" };
      if (settled || signal.aborted) return { ...meta, outcome: "skipped", skipReason: "cancelled" };
      const binding = Object.freeze({ ...sample.binding });
      let invalid;
      try { invalid = revalidateScore(binding, await options.revalidate()); }
      catch { return { ...meta, outcome: "review", skipReason: "auth_changed" }; }
      if (invalid) return { ...meta, outcome: "review", skipReason: invalid };
      if (settled || signal.aborted) return { ...meta, outcome: "skipped", skipReason: "cancelled" };
      settled = true;
      // Commit the winning measurement before abort listeners or the caller can re-enter.
      classDone = true;
      cleanup();
      record({ classifier: { ...meta, outcome: "low", fastPathTaken: true } });
      resolve({ source: "classifier", decision: "allow", binding, breaker: "ignore" });
      reviewer.abort();
      return { ...meta, outcome: "low", fastPathTaken: true };
    }

    outstanding++;
    void bounded(measure, classifier.signal, clock).then(attempt => {
      if (classDone) return;
      if ("value" in attempt) record({ classifier: attempt.value });
      else if (attempt.failure === "cancelled") record({ classifier: { ...base, latencyMs: latency(),
        outcome: "skipped", skipReason: "cancelled" } });
      else record({ classifier: { ...base, latencyMs: latency(), outcome: attempt.failure } });
    }).finally(() => { outstanding--; classDone = true; cleanup(); });
  });
}
