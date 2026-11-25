import type { SessionId } from "@chili/protocol";
import type { ToolExecutionGate, ToolReviewRequest } from "@chili/tools";
import { EXECUTION_REVIEW_MODULE_ID, assertSupportedPermissionProfile, samePermissionRevision, ToolReviewError, type ReviewSettings } from "./approval.js";
import type { HostModuleRegistry } from "./hooks.js";

export { EXECUTION_REVIEW_MODULE_ID } from "./approval.js";

/** Host-enforced adapter; optional modules can neither replace nor bypass the required reviewer. */
export function createModuleExecutionGate(options: {
  modules: HostModuleRegistry;
  settings: (sessionId: SessionId) => ReviewSettings | Promise<ReviewSettings>;
  assertRequestCurrent?: (request: ToolReviewRequest) => Promise<void>;
}): ToolExecutionGate {
  if (!options.modules.hasReview(EXECUTION_REVIEW_MODULE_ID)) {
    throw new Error(`Host requires the registered ${EXECUTION_REVIEW_MODULE_ID} review module.`);
  }
  return { async review(request, signal, failures) {
    const reviewSignal = failures && signal ? AbortSignal.any([signal, failures.signal]) : failures?.signal ?? signal;
    const settings = await options.settings(request.sessionId);
    assertSupportedPermissionProfile(settings.profile);
    const assertSettingsCurrent = async (): Promise<void> => {
      reviewSignal?.throwIfAborted();
      if (!samePermissionRevision(settings, await options.settings(request.sessionId))) {
        throw new ToolReviewError("Execution review settings changed; prepare and review this action again.");
      }
    };
    await assertSettingsCurrent();
    const permit = settings.profile === "full-access"
      ? { decision: "allow" as const }
      : await options.modules.review(request, reviewSignal, failures);
    return { ...permit, assertCurrent: async () => {
      await assertSettingsCurrent();
      await options.assertRequestCurrent?.(request);
      if ("assertCurrent" in permit) await permit.assertCurrent?.();
      await assertSettingsCurrent();
    } };
  } };
}
