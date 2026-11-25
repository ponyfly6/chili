import { randomUUID } from "node:crypto";
import type { RuntimePermissionProfileId, SessionId } from "@chili/protocol";
import type { PermissionTargets } from "../sandbox/contract.js";
import type { ExecutionPlan } from "./plan.js";
import { shellEnvDigest } from "./plan.js";

export type ToolReviewSource = "policy" | "model" | "extension" | "user" | "classifier";

/** What one permit authorizes: exactly one execution of one plan (design §2 `permit`). */
export interface ExecutionGrant {
  readonly permitId: string;
  readonly plan: ExecutionPlan;
  readonly profile: RuntimePermissionProfileId;
  readonly source: ToolReviewSource;
  /** A person's approval scope when `source` is `user` (process lists show it). */
  readonly humanScope?: "once" | "session" | "memory";
  /** Approved increments ("本次已批准"); empty for in-sandbox actions. */
  readonly approved: PermissionTargets;
  readonly settingsRevision?: number;
  readonly globalRevision?: number;
  readonly issuedAt: number;
}

/** Opaque handle. Only the issuing Host can resolve it; copies and look-alikes are rejected. */
export interface ExecutionPermit {
  readonly permitId: string;
  /** Display-safe description for tool events. */
  readonly summary: string;
}

/** Facts the consumer observed at its last pre-effect boundary. */
export interface ExecutionPermitBinding {
  callId?: string;
  attemptId?: string;
  planDigest?: string;
  shell?: { command: string; cwd: string; background: boolean; env?: Readonly<Record<string, string>> };
}

export class ClassifierScoreExpiredError extends Error {
  constructor() { super("The classifier score expired; this action requires full review."); }
}

export class ExecutionPermitError extends Error {
  override readonly name = "ExecutionPermitError";
}

interface PermitState {
  grant: ExecutionGrant;
  status: "issued" | "consumed" | "revoked";
  reason?: string;
}

const UNCONSUMED_TTL_MS = 30 * 60_000;

/**
 * Host-held authority for one-time execution permits. A permit is consumed
 * atomically exactly once, at the last boundary that can still prevent the
 * side effect (for Bash: immediately before spawn).
 */
export class ExecutionPermitIssuer {
  private readonly states = new WeakMap<ExecutionPermit, PermitState>();
  private readonly unconsumed = new Map<SessionId, Set<ExecutionPermit>>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(grant: Omit<ExecutionGrant, "permitId" | "issuedAt">): ExecutionPermit {
    const permitId = `permit_${randomUUID()}`;
    const full: ExecutionGrant = Object.freeze({ ...grant, permitId, issuedAt: this.now() });
    const permit: ExecutionPermit = Object.freeze({ permitId, summary: permitSummary(full) });
    this.states.set(permit, { grant: full, status: "issued" });
    const root = grant.plan.identity.rootSessionId;
    const set = this.unconsumed.get(root) ?? new Set();
    this.prune(set);
    set.add(permit);
    this.unconsumed.set(root, set);
    return permit;
  }

  /** Validates genuineness, that the permit is still unused and (optionally) that it matches the operation. */
  inspect(permit: unknown, binding?: ExecutionPermitBinding): ExecutionGrant {
    const state = this.usable(permit);
    if (binding) assertBinding(state.grant, binding);
    return state.grant;
  }

  assertUsable(permit: unknown): void {
    this.usable(permit);
  }

  isConsumed(permit: unknown): boolean {
    return this.states.get(permit as ExecutionPermit)?.status === "consumed";
  }

  /** Atomically consumes the permit after checking it matches the operation about to start. */
  consume(permit: unknown, binding: ExecutionPermitBinding = {}): ExecutionGrant {
    const state = this.usable(permit);
    assertBinding(state.grant, binding);
    state.status = "consumed";
    this.unconsumed.get(state.grant.plan.identity.rootSessionId)?.delete(permit as ExecutionPermit);
    return state.grant;
  }

  revoke(permit: ExecutionPermit, reason: string): void {
    const state = this.states.get(permit);
    if (state?.status !== "issued") return;
    state.status = "revoked";
    state.reason = reason;
    this.unconsumed.get(state.grant.plan.identity.rootSessionId)?.delete(permit);
  }

  /** Revokes every unused permit of a root session (deny-with-feedback, policy tightening). */
  revokeRoot(rootSessionId: SessionId, reason: string): number {
    const set = this.unconsumed.get(rootSessionId);
    if (!set) return 0;
    let revoked = 0;
    for (const permit of set) {
      const state = this.states.get(permit);
      if (state?.status === "issued") {
        state.status = "revoked";
        state.reason = reason;
        revoked++;
      }
    }
    this.unconsumed.delete(rootSessionId);
    return revoked;
  }

  private usable(permit: unknown): PermitState {
    const state = typeof permit === "object" && permit !== null ? this.states.get(permit as ExecutionPermit) : undefined;
    if (!state) throw new ExecutionPermitError("The execution permit was not issued by this Host.");
    if (state.status === "consumed") throw new ExecutionPermitError("The execution permit has already been used; request and review a new call.");
    if (state.status === "revoked") throw new ExecutionPermitError(`The execution permit was revoked: ${state.reason ?? "policy changed"}.`);
    if (this.now() - state.grant.issuedAt > UNCONSUMED_TTL_MS) {
      state.status = "revoked";
      state.reason = "it expired before execution started";
      throw new ExecutionPermitError("The execution permit expired before execution started; request a new call.");
    }
    return state;
  }

  private prune(set: Set<ExecutionPermit>): void {
    for (const permit of set) {
      const state = this.states.get(permit);
      if (!state || state.status !== "issued" || this.now() - state.grant.issuedAt > UNCONSUMED_TTL_MS) set.delete(permit);
    }
  }
}

function assertBinding(grant: ExecutionGrant, binding: ExecutionPermitBinding): void {
  const { plan } = grant;
  if (binding.callId !== undefined && binding.callId !== plan.identity.callId) {
    throw new ExecutionPermitError("The execution permit belongs to a different tool call.");
  }
  if (binding.attemptId !== undefined && binding.attemptId !== plan.identity.attemptId) {
    throw new ExecutionPermitError("The execution permit belongs to a different attempt.");
  }
  if (binding.planDigest !== undefined && binding.planDigest !== plan.digest) {
    throw new ExecutionPermitError("The execution permit belongs to a different plan.");
  }
  if (binding.shell) {
    const shell = plan.action.shell;
    if (!shell || shell.command !== binding.shell.command || plan.action.cwd !== binding.shell.cwd
      || shell.background !== binding.shell.background || shell.envDigest !== shellEnvDigest(binding.shell.env)) {
      throw new ExecutionPermitError("The shell launch does not match the approved command, cwd, environment or background mode.");
    }
  }
}

function permitSummary(grant: ExecutionGrant): string {
  const targets = grant.approved.network.length + grant.approved.write.length;
  return `${grant.profile}/${grant.source}${targets ? ` +${targets} grant${targets === 1 ? "" : "s"}` : ""}`;
}
