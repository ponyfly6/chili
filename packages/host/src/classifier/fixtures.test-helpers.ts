import type { ClassifierClock, EligibilityInput, ScoreBinding } from "./index.js";

export const binding: ScoreBinding = {
  rootSessionId: "root", actionKey: "action", scoredAtCallSeq: 1, reviewEvidenceVersion: "human-1",
  settingsVersion: 0, delegationVersion: "root", authorizationVersion: "auth-1", ruleVersion: "r1",
};
export const live = { ...binding, currentSeq: 1 };
export const eligible: EligibilityInput = {
  profile: "auto-review", enabled: true, disposition: "full_review", action: { kind: "other" },
};

export class ManualClock implements ClassifierClock {
  time = 0;
  timers = new Set<() => void>();
  now = () => this.time;
  schedule = (callback: () => void, ms: number) => {
    if (ms !== 6000) throw new Error("Wrong deadline");
    this.timers.add(callback);
    return () => { this.timers.delete(callback); };
  };
  expire() {
    this.time += 6000;
    for (const callback of [...this.timers]) callback();
  }
}
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
