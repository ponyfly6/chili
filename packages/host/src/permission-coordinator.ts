import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import type { SessionId, ToolCallId, TurnId } from "@chili/protocol";
import {
  ActionKeyer,
  assessExecution,
  canonicalJson,
  ExecutionPermitIssuer,
  type ExecutionAssessment,
  type ExecutionPlan,
  type HardDenyContext,
  type HumanApprovalAction,
  type HumanApprovalBroker,
  type HumanApprovalRequest,
  type SandboxCapabilities,
  type ToolPreauthorizationHooks,
  type ToolReviewFailureGuard,
  type ToolReviewRequest,
} from "@chili/tools";
import type { RuntimePermissionProfileId } from "@chili/protocol";

/** Codex guardian thresholds (`circuit_breaker.rs:3-7`). */
export const AUTO_REVIEW_MAX_CONSECUTIVE_DENIALS = 3;
export const AUTO_REVIEW_MAX_RECENT_DENIALS = 10;
export const AUTO_REVIEW_DENIAL_WINDOW = 50;

const HUMAN_OPTIONS: readonly HumanApprovalAction[] = Object.freeze(["allow_once", "allow_session", "deny", "deny_with_feedback"]);
const MAX_CARD_ACTION_CHARS = 16_000;

export interface PermissionCoordinatorOptions {
  /** Human approval queue; absent means no interactive client can decide. */
  broker?: HumanApprovalBroker;
  /** Capabilities of the restricted shell backend (cached by the caller). */
  capabilities?: () => Promise<SandboxCapabilities | undefined>;
  hardDeny?: HardDenyContext;
  /** Persist the feedback and submit it as the root session's next input (design §6.3). */
  onDenyWithFeedback?: (input: { rootSessionId: SessionId; rootTurnId: TurnId; callId: ToolCallId; feedback: string }) => void | Promise<void>;
  permits?: ExecutionPermitIssuer;
  actionKeys?: ActionKeyer;
  createId?: (prefix: string) => string;
}

export type HumanResolution =
  | { kind: "approved"; scope: "once" | "session" | "memory"; approvalId?: string }
  | { kind: "denied"; reason: string };

interface RememberedAction {
  actorSessionId: SessionId;
  revision: number;
  globalRevision?: number;
}

/**
 * Host-side permission state shared by the module gate, the built-in review
 * module and the shell runner: one permit authority, the session approval
 * memory, the per-root-turn denial breaker, and root-turn interruption.
 */
export class PermissionCoordinator {
  readonly permits: ExecutionPermitIssuer;
  readonly actionKeys: ActionKeyer;
  readonly breaker = new ReviewDenialBreaker();
  private readonly turns = new RootTurnGuards();
  private readonly memory = new Map<SessionId, Map<string, RememberedAction>>();
  private readonly pendingInterruptions = new Map<string, Error>();
  private readonly hardDeny: HardDenyContext;

  constructor(private readonly options: PermissionCoordinatorOptions = {}) {
    this.permits = options.permits ?? new ExecutionPermitIssuer();
    this.actionKeys = options.actionKeys ?? new ActionKeyer();
    this.hardDeny = options.hardDeny ?? hostHardDenyContext();
  }

  get hasBroker(): boolean { return this.options.broker !== undefined; }

  async assess(request: ToolReviewRequest, profile: RuntimePermissionProfileId): Promise<ExecutionAssessment> {
    const capabilities = profile === "full-access" || request.toolName !== "bash" ? undefined : await this.options.capabilities?.();
    return assessExecution(request, { profile, hardDeny: this.hardDeny, ...(capabilities ? { capabilities } : {}) });
  }

  /** Registers the prompt guard under its root turn; returns the interruption if that turn already ended. */
  track(request: ToolReviewRequest, failures: ToolReviewFailureGuard | undefined): Error | undefined {
    const plan = request.plan;
    if (!plan || !failures) return undefined;
    return this.turns.track(plan.identity.rootSessionId, plan.identity.rootTurnId, failures);
  }

  /** Ends the root turn for every session that issued calls in it (root, nested, sub-agents). */
  interruptRootTurn(rootSessionId: SessionId, rootTurnId: TurnId, error: Error): void {
    this.turns.interrupt(rootSessionId, rootTurnId, error);
  }

  /** Defer an interruption until the current module review has returned its decision. */
  scheduleInterruption(plan: ExecutionPlan, error: Error): void {
    this.pendingInterruptions.set(turnKey(plan.identity.rootSessionId, plan.identity.rootTurnId), error);
  }

  applyScheduledInterruption(plan: ExecutionPlan | undefined): void {
    if (!plan) return;
    const key = turnKey(plan.identity.rootSessionId, plan.identity.rootTurnId);
    const error = this.pendingInterruptions.get(key);
    if (!error) return;
    this.pendingInterruptions.delete(key);
    this.interruptRootTurn(plan.identity.rootSessionId, plan.identity.rootTurnId, error);
  }

  recall(plan: ExecutionPlan, settings: { revision: number; globalRevision?: number }): boolean {
    const entry = this.memory.get(plan.identity.rootSessionId)?.get(this.actionKeys.keyFor(plan));
    return entry !== undefined && entry.actorSessionId === plan.identity.actorSessionId
      && entry.revision === settings.revision && entry.globalRevision === settings.globalRevision;
  }

  remember(plan: ExecutionPlan, settings: { revision: number; globalRevision?: number }): void {
    const root = plan.identity.rootSessionId;
    const entries = this.memory.get(root) ?? new Map<string, RememberedAction>();
    entries.set(this.actionKeys.keyFor(plan), {
      actorSessionId: plan.identity.actorSessionId, revision: settings.revision,
      ...(settings.globalRevision === undefined ? {} : { globalRevision: settings.globalRevision }),
    });
    this.memory.set(root, entries);
  }

  /** Session end, archive or deletion clears its approvals and unused permits. */
  forgetSession(rootSessionId: SessionId): void {
    this.memory.delete(rootSessionId);
    this.permits.revokeRoot(rootSessionId, "the session ended");
  }

  /**
   * Shows one card and waits outside dispatch slots and module timeouts.
   * Rejects with the signal's reason on cancellation; the broker closes the card.
   */
  async requestHuman(
    request: ToolReviewRequest, assessment: Extract<ExecutionAssessment, { kind: "escalation" }>,
    settings: { revision: number; globalRevision?: number }, signal: AbortSignal | undefined, hooks?: ToolPreauthorizationHooks,
  ): Promise<HumanResolution> {
    const plan = request.plan;
    if (!plan) return { kind: "denied", reason: "This action needs the user's approval but has no execution plan; it was not run." };
    if (this.recall(plan, settings)) return { kind: "approved", scope: "memory" };
    const broker = this.options.broker;
    if (!broker) {
      return { kind: "denied", reason: "This action needs the user's approval, but no interactive client is connected; it was not run." };
    }
    const approvalId = this.options.createId?.("approval") ?? `approval_${randomUUID()}`;
    const card: HumanApprovalRequest = {
      approvalId,
      rootSessionId: plan.identity.rootSessionId,
      rootTurnId: plan.identity.rootTurnId,
      actorSessionId: plan.identity.actorSessionId,
      ...(plan.identity.actorLabel ? { actorLabel: plan.identity.actorLabel } : {}),
      callId: plan.identity.callId,
      toolName: plan.action.toolName,
      action: cardAction(plan),
      cwd: plan.action.cwd,
      background: plan.action.shell?.background ?? false,
      ...(plan.authority.justification !== undefined ? { justification: plan.authority.justification } : {}),
      grants: assessment.grants,
      options: HUMAN_OPTIONS,
      planDigest: plan.digest,
    };
    const resume = hooks?.approvalWait?.();
    let outcome: Awaited<ReturnType<HumanApprovalBroker["request"]>>;
    try {
      signal?.throwIfAborted();
      outcome = await broker.request(card, signal ?? new AbortController().signal);
    } finally {
      await resume?.();
    }
    signal?.throwIfAborted();
    if (!outcome || typeof outcome !== "object") return { kind: "denied", reason: "The approval client returned an invalid outcome; the action was not run." };
    if (outcome.status === "unavailable") {
      return { kind: "denied", reason: `This action needs the user's approval, but no interactive client can decide (${String(outcome.reason).slice(0, 500)}); it was not run.` };
    }
    const action = outcome.status === "decided" ? outcome.decision?.action : undefined;
    switch (action) {
      case "allow_once":
        return { kind: "approved", scope: "once", approvalId };
      case "allow_session":
        this.remember(plan, settings);
        return { kind: "approved", scope: "session", approvalId };
      case "deny_with_feedback": {
        const feedback = typeof outcome.decision.feedback === "string" ? outcome.decision.feedback.trim() : "";
        if (!feedback) return { kind: "denied", reason: "The user denied this action." };
        const error = new Error(`The user denied ${plan.action.toolName} and asked for a different approach: ${feedback.slice(0, 4_000)}`);
        // End the root turn now: revoke unused permits, stop unstarted nested calls,
        // then deliver the feedback as the next input.
        this.permits.revokeRoot(plan.identity.rootSessionId, "the user denied an action with feedback");
        this.interruptRootTurn(plan.identity.rootSessionId, plan.identity.rootTurnId, error);
        try {
          await this.options.onDenyWithFeedback?.({
            rootSessionId: plan.identity.rootSessionId, rootTurnId: plan.identity.rootTurnId, callId: plan.identity.callId, feedback,
          });
        } catch { /* The turn is already interrupted; feedback delivery failure cannot authorize anything. */ }
        return { kind: "denied", reason: `${error.message} This turn was stopped.` };
      }
      case "deny":
        return { kind: "denied", reason: "The user denied this action." };
      default:
        // allow_always is MCP-only (design §7.1) and any other value fails closed.
        return { kind: "denied", reason: "The approval client returned an action this card did not offer; the action was not run." };
    }
  }
}

/** Per `(rootSessionId, rootTurnId)` count of the review model's explicit decisions (design §6.3). */
export class ReviewDenialBreaker {
  private readonly turns = new Map<SessionId, { turnId: TurnId; consecutive: number; recent: boolean[]; triggered: boolean; seen: Set<string> }>();

  record(rootSessionId: SessionId, rootTurnId: TurnId, decisionId: string, denied: boolean): { trip: boolean; consecutive: number; recentDenials: number } {
    let state = this.turns.get(rootSessionId);
    if (!state || state.turnId !== rootTurnId) {
      state = { turnId: rootTurnId, consecutive: 0, recent: [], triggered: false, seen: new Set() };
      this.turns.set(rootSessionId, state);
    }
    if (state.seen.has(decisionId)) return { trip: false, consecutive: state.consecutive, recentDenials: state.recent.filter(Boolean).length };
    state.seen.add(decisionId);
    state.consecutive = denied ? state.consecutive + 1 : 0;
    state.recent.push(denied);
    if (state.recent.length > AUTO_REVIEW_DENIAL_WINDOW) state.recent.shift();
    const recentDenials = state.recent.filter(Boolean).length;
    const exceeded = state.consecutive >= AUTO_REVIEW_MAX_CONSECUTIVE_DENIALS || recentDenials >= AUTO_REVIEW_MAX_RECENT_DENIALS;
    const trip = denied && exceeded && !state.triggered;
    if (trip) state.triggered = true;
    return { trip, consecutive: state.consecutive, recentDenials };
  }
}

class RootTurnGuards {
  private readonly roots = new Map<SessionId, { turnId: TurnId; guards: Set<ToolReviewFailureGuard>; interrupted?: Error }>();

  track(rootSessionId: SessionId, rootTurnId: TurnId, guard: ToolReviewFailureGuard): Error | undefined {
    let state = this.roots.get(rootSessionId);
    if (!state || state.turnId !== rootTurnId) {
      state = { turnId: rootTurnId, guards: new Set() };
      this.roots.set(rootSessionId, state);
    }
    state.guards.add(guard);
    if (state.interrupted) guard.interrupt(state.interrupted);
    return state.interrupted;
  }

  interrupt(rootSessionId: SessionId, rootTurnId: TurnId, error: Error): void {
    let state = this.roots.get(rootSessionId);
    if (!state || state.turnId !== rootTurnId) {
      state = { turnId: rootTurnId, guards: new Set() };
      this.roots.set(rootSessionId, state);
    }
    state.interrupted ??= error;
    for (const guard of state.guards) guard.interrupt(state.interrupted);
  }
}

/** The home directory as the Host determines it; a call's HOME override is never trusted. */
export function hostHardDenyContext(): HardDenyContext {
  const info = userInfo();
  const aliases: string[] = [];
  try {
    const canonical = realpathSync.native(info.homedir);
    if (canonical !== info.homedir) aliases.push(canonical);
  } catch { /* A missing home still matches its literal path. */ }
  return { homeDirectory: info.homedir, username: info.username, homeAliases: aliases };
}

function cardAction(plan: ExecutionPlan): string {
  const text = plan.action.shell?.command ?? canonicalJson({ tool: plan.action.toolName, input: plan.action.input });
  return text.length > MAX_CARD_ACTION_CHARS ? `${text.slice(0, MAX_CARD_ACTION_CHARS)}\n[… ${text.length - MAX_CARD_ACTION_CHARS} more characters; the full action is in the plan digest ${plan.digest}]` : text;
}

function turnKey(rootSessionId: SessionId, rootTurnId: TurnId): string {
  return `${rootSessionId}\0${rootTurnId}`;
}
