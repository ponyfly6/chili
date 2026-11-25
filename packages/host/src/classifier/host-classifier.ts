import { timestampNow, type SessionId } from "@chili/protocol";
import type { ObservableEventStore, SqliteEventStore } from "@chili/store";
import { canonicalJson, digestOf, redactReviewEvidence, redactToolInputEnv, type ExecutionAssessment, type ExecutionPlan, type ToolReviewRequest } from "@chili/tools";
import type { ReviewSettings } from "../approval.js";
import { classifyDecision, type Classification } from "./decisions.js";
import type { ClassifierCredential } from "./credentials.js";
import type { Json } from "./evidence.js";
import { RootCallSequence, RULE_VERSION, classifierEligibility, readClassifierSettings, type EligibilityInput,
  type LiveReviewState, type ReviewMetadata } from "./policy.js";
import { StoreEvidence } from "./store-evidence.js";

type Escalation = Extract<ExecutionAssessment, { kind: "escalation" }>;
export type DecisionsFetch = NonNullable<Parameters<typeof classifyDecision>[0]["fetch"]>;

export function classifierActionKey(plan: ExecutionPlan, assessment: Escalation): string {
  return digestOf([plan.digest, assessment.requested, assessment.mcp]);
}

export function eligibilityFor(request: ToolReviewRequest, settings: ReviewSettings, assessment: ExecutionAssessment): EligibilityInput {
  const shell = request.plan?.authority.sandbox;
  const mcp = request.resources?.permission === "mcp";
  return { enabled: readClassifierSettings(settings).enabled, profile: settings.profile,
    disposition: assessment.kind === "escalation" ? "full_review" : assessment.kind === "sandboxed" ? "direct"
      : assessment.refusal === "hard_deny" ? "hard_deny" : "unsupported",
    action: request.toolName === "bash" ? { kind: "shell", sandboxPermissions: shell === "use_default" ? shell : "require_escalated" }
      : mcp ? { kind: "mcp", approvalMode: assessment.kind === "escalation" && assessment.mcp?.route === "review" ? "auto" : "prompt" }
      : { kind: "other" } };
}

export class HostClassifier {
  private readonly sequences = new Map<SessionId, { calls: RootCallSequence; end: number }>();
  private readonly journals = new Map<SessionId, { root: SessionId; key: string; evidence: StoreEvidence }>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly credential: ClassifierCredential | undefined;

  constructor(private readonly store: SqliteEventStore, private readonly events: ObservableEventStore,
    credential: ClassifierCredential | undefined, private readonly fetch?: DecisionsFetch) {
    this.credential = credential;
  }

  nextCallSeq(root: SessionId): number {
    let state = this.sequences.get(root);
    if (!state || state.calls.current === state.end) {
      const size = 256;
      const end = this.store.reserveReviewCallRange(root, size);
      state = { calls: new RootCallSequence(end - size), end };
      this.sequences.set(root, state);
    }
    return state.calls.next();
  }

  forgetSession(session: SessionId): void {
    this.sequences.delete(session);
    for (const [actor, entry] of this.journals) {
      if (actor === session || entry.root === session) this.journals.delete(actor);
    }
  }

  record(request: ToolReviewRequest, patch: ReviewMetadata): void {
    const { sessionId, callId } = request;
    const key = JSON.stringify([sessionId, callId]);
    const write = (this.writes.get(key) ?? Promise.resolve()).then(async () => {
      const status = this.store.toolCallStatus(sessionId, callId);
      if (status) await this.events.append({ type: "tool.call_updated", id: crypto.randomUUID(), time: timestampNow(), sessionId,
        payload: { callId, status, metadata: { reviewObservation: true, review: patch } } });
    }).catch(() => { /* Observability must never grant or deny a call. */ });
    this.writes.set(key, write);
    void write.then(() => { if (this.writes.get(key) === write) this.writes.delete(key); });
  }

  async drain(): Promise<void> { while (this.writes.size) await Promise.all(this.writes.values()); }

  recordSkipped(request: ToolReviewRequest, settings: ReviewSettings, assessment: ExecutionAssessment): void {
    const config = readClassifierSettings(settings);
    const route = classifierEligibility(eligibilityFor(request, settings, assessment));
    if (!route.eligible) this.record(request, { classifierEligible: false, classifier: {
      purpose: "classify", mode: config.fastPath ? "fast" : "shadow", outcome: "skipped", threshold: config.threshold,
      ruleVersion: RULE_VERSION, latencyMs: 0, costUsd: "unknown", fastPathTaken: false, skipReason: route.skipReason,
    } });
  }

  private evidence(plan: ExecutionPlan, settings: ReviewSettings): StoreEvidence {
    const { delegationChain, rootSessionId, actorSessionId } = plan.identity;
    const key = digestOf([delegationChain, settings.revision, settings.globalRevision, settings.reviewInstructions]);
    const existing = this.journals.get(actorSessionId);
    if (existing?.key === key) return existing.evidence;
    const evidence = new StoreEvidence(this.store, delegationChain, settings.reviewInstructions, this.credential);
    this.journals.set(actorSessionId, { root: rootSessionId, key, evidence });
    return evidence;
  }

  live(plan: ExecutionPlan, settings: ReviewSettings, assessment: ExecutionAssessment): LiveReviewState {
    const evidence = this.evidence(plan, settings);
    if (!evidence.sync() || assessment.kind !== "escalation" || settings.profile !== "auto-review")
      throw new Error("Incomplete classifier authority or evidence");
    const { rootSessionId } = plan.identity;
    return { rootSessionId, actionKey: classifierActionKey(plan, assessment),
      currentSeq: this.sequences.get(rootSessionId)?.calls.current ?? -1,
      settingsVersion: settings.revision, reviewEvidenceVersion: String(evidence.humanVersion),
      delegationVersion: digestOf([plan.version.delegation, evidence.delegationVersion]),
      authorizationVersion: digestOf([settings.globalRevision, evidence.authorizationVersion, this.store.rootApprovalSequence(rootSessionId),
        settings.classifier, assessment.grants]),
      ruleVersion: RULE_VERSION };
  }

  async classify(plan: ExecutionPlan, settings: ReviewSettings, assessment: Escalation, signal: AbortSignal): Promise<Classification> {
    const skip = (skipReason: "no_key" | "incomplete_evidence") =>
      ({ result: "review", outcome: "skipped", skipReason, costUsd: "unknown" } as const);
    if (!this.credential) return skip("no_key");
    if (plan.identity.callSeq === undefined) return skip("incomplete_evidence");
    const evidence = this.evidence(plan, settings);
    let state: LiveReviewState;
    try { state = this.live(plan, settings, assessment); } catch { return skip("incomplete_evidence"); }
    const { currentSeq: _, ...binding } = state;
    const { input, ...description } = plan.action;
    // Env override values are masked by the same rule as events, cards and the full reviewer (design §9.5).
    const prepared = evidence.journal.prepare({ toolName: plan.action.toolName,
      parameters: { input: redactReviewEvidence(redactToolInputEnv(input)) as Json, description: JSON.parse(canonicalJson(redactReviewEvidence(description))),
        actor: plan.identity, authority: plan.authority } as unknown as Json,
      permissionDelta: { requested: assessment.requested, grants: assessment.grants, ...(assessment.mcp && { mcp: assessment.mcp }) } as unknown as Json,
    }, evidence.coverage);
    return classifyDecision({ credential: this.credential, binding: { ...binding, scoredAtCallSeq: plan.identity.callSeq },
      evidence: prepared, signal, ...(this.fetch && { fetch: this.fetch }) });
  }
}
