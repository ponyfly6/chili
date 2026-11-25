import type { SessionId } from "@chili/protocol";
import {
  EMPTY_PERMISSION_TARGETS,
  sameObjectIdentity,
  type PermissionTargets,
  type ExecutionAssessment,
  type ToolExecutionGate,
  type ToolPreauthorization,
  type ToolReviewRequest,
  type ToolReviewResult,
  type ToolReviewSource,
} from "@chili/tools";
import { EXECUTION_REVIEW_MODULE_ID, assertSupportedPermissionProfile, samePermissionRevision, ToolReviewError, type ReviewSettings } from "./approval.js";
import type { HostModuleRegistry } from "./hooks.js";
import { classifierActionKey, type HostClassifier } from "./classifier/host-classifier.js";
import { PermissionCoordinator } from "./permission-coordinator.js";

export { EXECUTION_REVIEW_MODULE_ID } from "./approval.js";

/**
 * Opaque record minted by `preauthorize` for one plan: the settings it was
 * prepared under and, for a human approval, its scope. Only this gate mints it.
 */
interface PreauthorizationToken {
  readonly planDigest: string;
  readonly profile: ReviewSettings["profile"];
  readonly revision: number;
  readonly globalRevision?: number;
  readonly human?: "once" | "session" | "memory";
  /** Increments (with object identities) as shown on the card or assessed before review. */
  readonly increments?: PermissionTargets;
}

/**
 * Host-enforced adapter; optional modules can neither replace nor bypass the
 * required reviewer. The human step runs in `preauthorize`, before the call
 * takes a dispatch slot or lock and outside module timeouts (design §2.2).
 */
export function createModuleExecutionGate(options: {
  modules: HostModuleRegistry;
  settings: (sessionId: SessionId) => ReviewSettings | Promise<ReviewSettings>;
  assertRequestCurrent?: (request: ToolReviewRequest) => Promise<void>;
  coordinator?: PermissionCoordinator;
  classifier?: HostClassifier;
}): ToolExecutionGate {
  if (!options.modules.hasReview(EXECUTION_REVIEW_MODULE_ID)) {
    throw new Error(`Host requires the registered ${EXECUTION_REVIEW_MODULE_ID} review module.`);
  }
  const coordinator = options.coordinator ?? new PermissionCoordinator();
  const tokens = new WeakSet<PreauthorizationToken>();
  const refusal = (assessment: Extract<ExecutionAssessment, { kind: "refused" }>): ToolReviewResult => ({
    decision: "deny", source: "policy", reason: assessment.reason, refusal: assessment.refusal,
  });

  return {
    async preauthorize(request, signal, hooks, failures): Promise<ToolPreauthorization> {
      const leave = coordinator.enterTurn(request.plan);
      try { return await preauthorizeCall(request, signal, hooks, failures); } finally { leave(); }
    },

    async review(request, signal, failures, preauthorization): Promise<ToolReviewResult> {
      const leave = coordinator.enterTurn(request.plan);
      try { return await reviewCall(request, signal, failures, preauthorization); } finally { leave(); }
    },
  };

  async function preauthorizeCall(...[request, signal, hooks, failures]: Parameters<NonNullable<ToolExecutionGate["preauthorize"]>>): Promise<ToolPreauthorization> {
      const waitSignal = failures && signal ? AbortSignal.any([signal, failures.signal]) : failures?.signal ?? signal;
      const interrupted = coordinator.track(request, failures);
      if (interrupted) return { decision: "deny", source: "policy", reason: `This turn was stopped: ${interrupted.message}` };
      const settings = await options.settings(request.sessionId);
      assertSupportedPermissionProfile(settings.profile);
      if (!matchesBinding(request, settings)) {
        return { decision: "deny", source: "policy", reason: PREPARED_UNDER_OTHER_SETTINGS };
      }
      const assessment = await coordinator.assess(request, settings.profile);
      if (settings.classifier?.enabled && (settings.profile !== "auto-review" || assessment.kind !== "escalation")) {
        options.classifier?.recordSkipped(request, settings, assessment);
      }
      if (assessment.kind === "refused") return { decision: "deny", source: "policy", reason: assessment.reason, refusal: assessment.refusal };
      const increments = assessment.kind === "escalation" ? assessment.requested : undefined;
      const mint = (human?: PreauthorizationToken["human"]): ToolPreauthorization => {
        // The plan is bound to the mode and versions it was prepared under (design §2.2 step 5).
        const token: PreauthorizationToken = Object.freeze({
          planDigest: request.plan?.digest ?? "", profile: settings.profile, revision: settings.revision,
          ...(settings.globalRevision === undefined ? {} : { globalRevision: settings.globalRevision }),
          ...(human ? { human } : {}),
          ...(increments ? { increments } : {}),
        });
        tokens.add(token);
        return { decision: "continue", token };
      };
      if (settings.profile !== "request-approval" || assessment.kind !== "escalation") return mint();
      const resolution = await coordinator.requestHuman(request, assessment, settings, waitSignal, hooks);
      if (resolution.kind === "denied") return { decision: "deny", source: "user", reason: resolution.reason };
      return mint(resolution.scope);
  }

  async function reviewCall(...[request, signal, failures, preauthorization]: Parameters<ToolExecutionGate["review"]>): Promise<ToolReviewResult> {
      const reviewSignal = failures && signal ? AbortSignal.any([signal, failures.signal]) : failures?.signal ?? signal;
      coordinator.track(request, failures);
      const settings = await options.settings(request.sessionId);
      assertSupportedPermissionProfile(settings.profile);
      const assertSettingsCurrent = async (): Promise<void> => {
        reviewSignal?.throwIfAborted();
        const current = await options.settings(request.sessionId);
        // Queued, re-slotted, locked or about to spawn: the mode must still be the one the call was prepared under.
        if (current.profile !== settings.profile || !samePermissionRevision(settings, current) || !matchesBinding(request, current)) {
          throw new ToolReviewError("Execution review settings changed; prepare and review this action again.");
        }
      };
      if (!matchesBinding(request, settings)) throw new ToolReviewError(PREPARED_UNDER_OTHER_SETTINGS);
      await assertSettingsCurrent();
      const prepared = preauthorization as PreauthorizationToken | undefined;
      if (prepared !== undefined) {
        if (!tokens.has(prepared) || prepared.planDigest !== (request.plan?.digest ?? "")) {
          return { decision: "deny", source: "policy", reason: "This call's pre-authorization does not belong to its plan." };
        }
        // A plan prepared in one mode never executes under another: switching modes requires a new call.
        const freshModelReview = request.fullReviewOnly && settings.profile === "auto-review";
        if (prepared.profile !== settings.profile || (!freshModelReview && !samePermissionRevision(prepared, settings))) {
          throw new ToolReviewError("Permission settings changed after this call was prepared; prepare and request it again.");
        }
      }
      let assessment = await coordinator.assess(request, settings.profile);
      if (assessment.kind === "refused") return refusal(assessment);
      if (assessment.kind === "escalation" && prepared?.increments) {
        // The approval binds the objects that existed when the call was assessed and shown.
        if (!sameIncrements(prepared.increments, assessment.requested)) {
          throw new ToolReviewError("A write target changed while this call waited for approval; prepare and request it again.");
        }
        assessment = { ...assessment, requested: prepared.increments };
      }

      let permit: ToolReviewResult;
      if (settings.profile === "full-access") {
        permit = { decision: "allow", source: "policy" };
      } else if (settings.profile === "request-approval" && assessment.kind === "escalation") {
        if (!prepared?.human || prepared.planDigest !== request.plan?.digest) {
          return { decision: "deny", source: "policy", reason: "This action needs the user's approval; it was not approved." };
        }
        const source: ToolReviewSource = "user";
        const reason = prepared.human === "once" ? "Approved by the user for this call."
          : prepared.human === "session" ? "Approved by the user for this exact action in this session."
          : "Matches an action the user approved for this session.";
        // Extensions keep their append-only veto after the human decision.
        permit = await options.modules.review(request, reviewSignal, failures, { builtinResult: { decision: "allow", source, reason } });
      } else if (settings.profile === "auto-review" && assessment.kind === "escalation" && request.plan
        && coordinator.consumeCorrection(request.plan, assessment.requested)) {
        // The user approved this exact model-denied action once (design §6.2): skip this model review only.
        // Hard denials and backend limits were checked above; extensions keep their veto.
        permit = await options.modules.review(request, reviewSignal, failures, { builtinResult: { decision: "allow", source: "user",
          reason: "The user approved this exact action once after an automatic review denial." } });
      } else {
        try {
          permit = await options.modules.review(request, reviewSignal, failures);
        } finally {
          // A rejection circuit breaker trips only after this call's own decision is settled.
          coordinator.applyScheduledInterruption(request.plan);
        }
        if (permit.decision === "deny" && permit.source === "model" && request.plan && assessment.kind === "escalation") {
          coordinator.recordModelDenial(request.plan, assessment.requested);
        }
      }
      if (permit.decision === "deny") return { ...permit };
      if (permit.source === "classifier" && (!request.plan || assessment.kind !== "escalation"
        || permit.classifierActionKey !== classifierActionKey(request.plan, assessment))) {
        throw new ToolReviewError("Classifier decision does not cover the prepared increments; prepare and review this action again.");
      }
      if (request.plan) coordinator.recordDelegation(request.plan);

      const executionPermit = request.plan ? coordinator.issuePermit({
        plan: request.plan,
        profile: settings.profile,
        source: permit.source ?? "policy",
        approved: assessment.kind === "escalation" ? assessment.requested : EMPTY_PERMISSION_TARGETS,
        ...(permit.source === "user" && prepared?.human ? { humanScope: prepared.human } : {}),
        settingsRevision: settings.revision,
        ...(settings.globalRevision === undefined ? {} : { globalRevision: settings.globalRevision }),
      }) : undefined;
      return { ...permit, ...(executionPermit ? { permit: executionPermit } : {}), assertCurrent: async () => {
        if (permit.source !== "classifier") await assertSettingsCurrent();
        await options.assertRequestCurrent?.(request);
        if ("assertCurrent" in permit) await permit.assertCurrent?.();
        // The classifier's final checkpoint also reads the live settings.
        if (permit.source !== "classifier") await assertSettingsCurrent();
      } };
  }
}

function sameIncrements(before: PermissionTargets, after: PermissionTargets): boolean {
  if (JSON.stringify(before.network) !== JSON.stringify(after.network) || before.write.length !== after.write.length) return false;
  return before.write.every((target, index) => {
    const current = after.write[index]!;
    if (target.path !== current.path || target.kind !== current.kind) return false;
    if (!target.identity || !current.identity) return target.identity === current.identity;
    return sameObjectIdentity(target.identity, current.identity);
  });
}

const PREPARED_UNDER_OTHER_SETTINGS = "Permission settings changed after this call was prepared; prepare and request it again.";

/** The plan was prepared under exactly these settings (design §2 `version`). */
function matchesBinding(request: ToolReviewRequest, settings: ReviewSettings): boolean {
  const bound = request.plan?.version.permission;
  return !bound || (bound.profile === settings.profile && bound.revision === settings.revision && bound.globalRevision === settings.globalRevision);
}
