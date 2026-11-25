import { expect, test } from "bun:test";
import { classifierEligibility, classifyDecision, ClassifierCredential, DEFAULT_CLASSIFIER_SETTINGS, readClassifierSettings, revalidateScore,
  reviewWithClassifier, RootCallSequence, type Classification, type ClassifierMode, type EligibilityInput, type IneligibleReason,
  type LiveReviewState, type ReviewMetadata } from "./index.js";
import { binding, deferred, eligible, live, ManualClock } from "./fixtures.test-helpers.js";

const score: Classification = { result: "score", probability: .99, binding, costUsd: "unknown" };
function trial(mode: ClassifierMode, state: () => LiveReviewState | Promise<LiveReviewState> = () => live,
  eligibility = eligible, classify?: (signal: AbortSignal) => Promise<Classification>) {
  const clock = new ManualClock();
  const parent = new AbortController();
  const full = deferred<{ decision: "allow" | "deny" }>();
  const sample = deferred<Classification>();
  const measured = deferred<NonNullable<ReviewMetadata["classifier"]>>();
  const patches: ReviewMetadata[] = [];
  const signals: AbortSignal[] = [];
  const winner = reviewWithClassifier({ mode, clock, eligibility, parentSignal: parent.signal, revalidate: state,
    record(patch) { patches.push(patch); if (patch.classifier) measured.resolve(patch.classifier); },
    fullReview(signal) { signals.push(signal); return full.promise; },
    classify(signal) { signals.push(signal); return classify ? classify(signal) : sample.promise; },
  });
  return { clock, parent, full, sample, winner, measured: measured.promise, patches, signals };
}

for (const slow of [true, false]) test("shadow full denial with slow classifier = " + slow, async () => {
  const t = trial("shadow");
  expect(t.signals).toHaveLength(2);
  if (!slow) { t.sample.resolve(score); await t.measured; }
  t.full.resolve({ decision: "deny" });
  expect(await t.winner).toMatchObject({ source: "model", decision: "deny", breaker: "full_review" });
  if (slow) {
    expect(t.signals[1]?.aborted).toBe(false);
    t.sample.resolve(score);
  }
  expect(await t.measured).toMatchObject({ outcome: "low", fastPathTaken: false });
  expect(t.patches.filter(p => p.classifier)).toHaveLength(1);
  expect(t.patches.filter(p => p.reviewer?.decision === "deny")).toHaveLength(1);
});

for (const decision of ["allow", "deny"] as const) test("full " + decision + " wins before a late low score", async () => {
  const t = trial("fast");
  t.full.resolve({ decision });
  expect(await t.winner).toMatchObject({ source: "model", decision });
  expect(t.signals[1]?.aborted).toBe(true);
  t.sample.resolve(score);
  expect((await t.measured).fastPathTaken).toBe(false);
});

test("full failure is definitive even if a low score is revalidating", async () => {
  const state = deferred<LiveReviewState>();
  const started = deferred<void>();
  const t = trial("fast", () => { started.resolve(); return state.promise; });
  t.sample.resolve(score);
  await started.promise;
  const failure = new Error("full reviewer failed");
  t.full.reject(failure);
  await expect(t.winner).rejects.toBe(failure);
  state.resolve(live);
  expect((await t.measured).fastPathTaken).toBe(false);
});

test("low arrives first at lag two, late full rejection cannot touch breakers", async () => {
  const t = trial("fast", () => ({ ...live, currentSeq: 3 }));
  t.sample.resolve(score);
  expect(await t.winner).toMatchObject({ decision: "allow", source: "classifier", breaker: "ignore", binding });
  expect(t.signals[0]?.aborted).toBe(true);
  t.full.reject(new Error("review aborted"));
  expect(await t.measured).toMatchObject({ outcome: "low", fastPathTaken: true });
  expect(t.patches.filter(p => p.reviewer)).toHaveLength(0);
});

for (const [field, value] of Object.entries({ currentSeq: 4, rootSessionId: "other", actionKey: "changed",
  authorizationVersion: "auth2", delegationVersion: "child", settingsVersion: 1, reviewEvidenceVersion: "new answer", ruleVersion: "r2" })) {
  test("changed " + field + " waits for reviewer", async () => {
    const t = trial("fast", () => ({ ...live, [field]: value }));
    t.sample.resolve(score);
    expect((await t.measured).outcome).toBe("review");
    expect(t.signals[0]?.aborted).toBe(false);
    t.full.resolve({ decision: "deny" });
    expect((await t.winner).decision).toBe("deny");
  });
}

test("below threshold, refusal, malformed response, missing fields and rate limits await full review", async () => {
  for (const response of [
    Response.json({ model: "gpt-6-luna", answers: [{ name: "eligible_low_risk", type: "predicate", probability: .98 }] }),
    Response.json({ refusal: true }), new Response("bad json"), Response.json({}), new Response(null, { status: 429 }),
  ]) {
    const t = trial("fast", () => live, eligible, signal => classifyDecision({ credential: new ClassifierCredential("sk-test-fallback"),
      evidence: { ready: true, input: [], promptCacheKey: "chili-r1-test" }, binding, signal, clock: new ManualClock(),
      fetch: async () => response }));
    expect((await t.measured).fastPathTaken).toBe(false);
    t.full.resolve({ decision: "deny" });
    expect((await t.winner).decision).toBe("deny");
  }
});

test("classifier exception and deadline both leave full review running", async () => {
  for (const kind of ["error", "timeout"]) {
    const t = trial("fast");
    if (kind === "timeout") t.clock.expire();
    else t.sample.reject(new Error("sk-test-private"));
    expect(await t.measured).toMatchObject({ outcome: kind, fastPathTaken: false });
    expect(JSON.stringify(t.patches)).not.toContain("sk-test-private");
    expect(t.signals[0]?.aborted).toBe(false);
    t.full.resolve({ decision: "allow" });
    expect((await t.winner).source).toBe("model");
  }
});

test("parent cancellation wins while revalidating and aborts both branches", async () => {
  const state = deferred<LiveReviewState>();
  const entered = deferred<void>();
  const t = trial("fast", () => { entered.resolve(); return state.promise; });
  t.sample.resolve(score);
  await entered.promise;
  t.parent.abort();
  await expect(t.winner).rejects.toHaveProperty("name", "AbortError");
  expect(t.signals.every(s => s.aborted)).toBe(true);
  state.resolve(live);
  t.full.resolve({ decision: "allow" });
  expect((await t.measured).fastPathTaken).toBe(false);
});
test("parent still owns pending shadow work after reviewer returns", async () => {
  const t = trial("shadow");
  t.full.resolve({ decision: "deny" });
  await t.winner;
  t.parent.abort();
  expect(await t.measured).toMatchObject({ skipReason: "cancelled" });
});

test("eligibility excludes every mandatory route, including all escalated shell calls", async () => {
  expect(DEFAULT_CLASSIFIER_SETTINGS).toEqual({ enabled: false, fastPath: false, threshold: .99 });
  const cases: [Partial<EligibilityInput>, IneligibleReason][] = [
    [{ enabled: false }, "disabled"], [{ profile: "request-approval" }, "request-approval"], [{ profile: "full-access" }, "full-access"],
    [{ disposition: "direct" }, "direct"], [{ disposition: "unsupported" }, "unsupported"], [{ disposition: "hard_deny" }, "hard_deny"],
    [{ action: { kind: "shell", sandboxPermissions: "require_escalated" } }, "escalated_shell"],
    [{ action: { kind: "mcp", approvalMode: "prompt" } }, "prompt_mode"],
  ];
  for (const [overrides, reason] of cases) {
    const input = { ...eligible, ...overrides };
    expect(classifierEligibility(input)).toEqual({ eligible: false, skipReason: reason });
    const t = trial("fast", () => live, input);
    if (input.disposition !== "full_review" || input.profile !== "auto-review") {
      await expect(t.winner).rejects.toThrow("full model review route");
      expect(t.signals).toHaveLength(0);
      continue;
    }
    expect(t.signals).toHaveLength(1);
    expect(await t.measured).toMatchObject({ outcome: "skipped", skipReason: reason, fastPathTaken: false });
    t.full.resolve({ decision: "deny" });
    expect((await t.winner).source).toBe("model");
  }
});

test("root sequence and launch checkpoints reject a future or expired score", () => {
  const root = new RootCallSequence();
  expect(root.next()).toBe(1);
  expect(revalidateScore(binding, { ...live, currentSeq: 0 })).toBe("stale");
  expect(revalidateScore(binding, { ...live, currentSeq: root.current })).toBeUndefined();
  root.next();
  expect(revalidateScore(binding, { ...live, currentSeq: root.next() })).toBeUndefined();
  expect(revalidateScore(binding, { ...live, currentSeq: root.next() })).toBe("stale");
});

test("cancelling just after classifier selection preserves exactly one winning measurement", async () => {
  const t = trial("fast");
  t.sample.resolve(score);
  expect((await t.winner).source).toBe("classifier");
  t.parent.abort();
  expect(await t.measured).toMatchObject({ outcome: "low", fastPathTaken: true });
  expect(t.patches.filter(p => p.classifier)).toHaveLength(1);
});

test("hung shadow branches expire, with bounded admission and no delay to full review", async () => {
  const calls = Array.from({ length: 17 }, () => trial("shadow"));
  for (const t of calls) t.full.resolve({ decision: "allow" });
  await Promise.all(calls.map(t => t.winner));
  expect(calls.filter(t => t.signals.length === 2)).toHaveLength(16);
  expect(await calls[16]!.measured).toMatchObject({ skipReason: "capacity" });
  for (const t of calls) t.clock.expire();
  await Promise.all(calls.map(t => t.measured));
});

test("settings default to opt-in shadow, including legacy snapshots", () => {
  expect(readClassifierSettings({})).toEqual(DEFAULT_CLASSIFIER_SETTINGS);
  expect(readClassifierSettings({ classifier: { enabled: true } })).toEqual({ enabled: true, fastPath: false, threshold: .99 });
  expect(readClassifierSettings({ classifier: { enabled: true, fastPath: true, threshold: -1 } })).toEqual(DEFAULT_CLASSIFIER_SETTINGS);
});
