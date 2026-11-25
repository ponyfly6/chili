import type { SessionId } from "@chili/protocol";
import {
  EMPTY_PERMISSION_TARGETS,
  type ExecutionAssessment,
  type ToolExecutionGate,
  type ToolPreauthorization,
  type ToolReviewRequest,
  type ToolReviewResult,
  type ToolReviewSource,
} from "@chili/tools";
import { EXECUTION_REVIEW_MODULE_ID, assertSupportedPermissionProfile, samePermissionRevision, ToolReviewError, type ReviewSettings } from "./approval.js";
import type { HostModuleRegistry } from "./hooks.js";
import { PermissionCoordinator } from "./permission-coordinator.js";

export { EXECUTION_REVIEW_MODULE_ID } from "./approval.js";

/** Opaque proof that the human step approved this exact plan; only this gate can mint one. */
interface HumanApprovalToken {
  readonly planDigest: string;
  readonly scope: "once" | "session" | "memory";
  readonly revision: number;
  readonly globalRevision?: number;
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
}): ToolExecutionGate {
  if (!options.modules.hasReview(EXECUTION_REVIEW_MODULE_ID)) {
    throw new Error(`Host requires the registered ${EXECUTION_REVIEW_MODULE_ID} review module.`);
  }
  const coordinator = options.coordinator ?? new PermissionCoordinator();
  const tokens = new WeakSet<HumanApprovalToken>();
  const refusal = (assessment: Extract<ExecutionAssessment, { kind: "refused" }>): ToolReviewResult => ({
    decision: "deny", source: "policy", reason: assessment.reason,
  });

  return {
    async preauthorize(request, signal, hooks, failures): Promise<ToolPreauthorization> {
      const waitSignal = failures && signal ? AbortSignal.any([signal, failures.signal]) : failures?.signal ?? signal;
      const interrupted = coordinator.track(request, failures);
      if (interrupted) return { decision: "deny", source: "policy", reason: `This turn was stopped: ${interrupted.message}` };
      const settings = await options.settings(request.sessionId);
      assertSupportedPermissionProfile(settings.profile);
      const assessment = await coordinator.assess(request, settings.profile);
      if (assessment.kind === "refused") return { decision: "deny", source: "policy", reason: assessment.reason };
      if (settings.profile !== "request-approval" || assessment.kind !== "escalation") return { decision: "continue" };
      const resolution = await coordinator.requestHuman(request, assessment, settings, waitSignal, hooks);
      if (resolution.kind === "denied") return { decision: "deny", source: "user", reason: resolution.reason };
      const token: HumanApprovalToken = Object.freeze({
        planDigest: request.plan!.digest, scope: resolution.scope, revision: settings.revision,
        ...(settings.globalRevision === undefined ? {} : { globalRevision: settings.globalRevision }),
      });
      tokens.add(token);
      return { decision: "continue", token };
    },

    async review(request, signal, failures, preauthorization): Promise<ToolReviewResult> {
      const reviewSignal = failures && signal ? AbortSignal.any([signal, failures.signal]) : failures?.signal ?? signal;
      coordinator.track(request, failures);
      const settings = await options.settings(request.sessionId);
      assertSupportedPermissionProfile(settings.profile);
      const assertSettingsCurrent = async (): Promise<void> => {
        reviewSignal?.throwIfAborted();
        if (!samePermissionRevision(settings, await options.settings(request.sessionId))) {
          throw new ToolReviewError("Execution review settings changed; prepare and review this action again.");
        }
      };
      await assertSettingsCurrent();
      const assessment = await coordinator.assess(request, settings.profile);
      if (assessment.kind === "refused") return refusal(assessment);

      let permit: ToolReviewResult;
      if (settings.profile === "full-access") {
        permit = { decision: "allow", source: "policy" };
      } else if (settings.profile === "request-approval" && assessment.kind === "escalation") {
        const token = preauthorization as HumanApprovalToken | undefined;
        if (!token || !tokens.has(token) || token.planDigest !== request.plan?.digest) {
          return { decision: "deny", source: "policy", reason: "This action needs the user's approval; it was not approved." };
        }
        if (token.revision !== settings.revision || token.globalRevision !== settings.globalRevision) {
          throw new ToolReviewError("Permission settings changed while waiting for approval; prepare and request this action again.");
        }
        const source: ToolReviewSource = "user";
        const reason = token.scope === "once" ? "Approved by the user for this call."
          : token.scope === "session" ? "Approved by the user for this exact action in this session."
          : "Matches an action the user approved for this session.";
        // Extensions keep their append-only veto after the human decision.
        permit = await options.modules.review(request, reviewSignal, failures, { builtinResult: { decision: "allow", source, reason } });
      } else {
        try {
          permit = await options.modules.review(request, reviewSignal, failures);
        } finally {
          // A rejection circuit breaker trips only after this call's own decision is settled.
          coordinator.applyScheduledInterruption(request.plan);
        }
      }
      if (permit.decision === "deny") return { ...permit };
      if (request.plan) coordinator.recordDelegation(request.plan);

      const executionPermit = request.plan ? coordinator.issuePermit({
        plan: request.plan,
        profile: settings.profile,
        source: permit.source ?? "policy",
        approved: assessment.kind === "escalation" ? assessment.requested : EMPTY_PERMISSION_TARGETS,
        settingsRevision: settings.revision,
        ...(settings.globalRevision === undefined ? {} : { globalRevision: settings.globalRevision }),
      }) : undefined;
      return { ...permit, ...(executionPermit ? { permit: executionPermit } : {}), assertCurrent: async () => {
        await assertSettingsCurrent();
        await options.assertRequestCurrent?.(request);
        if ("assertCurrent" in permit) await permit.assertCurrent?.();
        await assertSettingsCurrent();
      } };
    },
  };
}
