import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { relative, sep } from "node:path";
import type { SessionId, ToolCallId, TurnId } from "@chili/protocol";
import type { DenialCorrectionRow } from "@chili/store";
import {
  ActionKeyer,
  assessExecution,
  canonicalJson,
  ExecutionPermitIssuer,
  type ExecutionPermit,
  HumanApprovalClosedError,
  type ExecutionAssessment,
  type ExecutionPlan,
  type HardDenyContext,
  type HumanApprovalAction,
  type HumanApprovalBroker,
  type HumanApprovalRequest,
  type SandboxCapabilities,
  type SandboxWriteTarget,
  type PermissionTargets,
  AGENT_METADATA_DIRECTORIES,
  canonicalAbsoluteResourcePath,
  delegatedTargetsRefusal,
  protectedStateRefusal,
  envCardLines,
  redactToolInputEnv,
  withObjectIdentities,
  type ToolPreauthorizationHooks,
  type ToolReviewFailureGuard,
  type ToolReviewRequest,
} from "@chili/tools";
import { APPROVAL_LIMITS, type RuntimePermissionProfileId } from "@chili/protocol";
import { delegatedAgentInput, hostOwnedPorts as registeredHostOwnedPorts } from "@chili/core";
import { workspaceBreadth } from "./workspace-breadth.js";
import { GIT_CONFIG_GRANT_NOTE, gitConfigWriteTargets, protectedWriteTargetRefusal } from "./sandbox-policy.js";

/** Codex guardian thresholds (`circuit_breaker.rs:3-7`). */
export const AUTO_REVIEW_MAX_CONSECUTIVE_DENIALS = 3;
export const AUTO_REVIEW_MAX_RECENT_DENIALS = 10;
export const AUTO_REVIEW_DENIAL_WINDOW = 50;

const MAX_DELEGATED_TURNS = 4_096;
/**
 * Durable denial corrections (design §6.2, §10 Store); the Host adapts its
 * SQLite store and announces the committed events. Without one, nothing is
 * correctable.
 */
export interface DenialCorrectionStore {
  recordModelDenial(input: { rootSessionId: SessionId; deniedCallId: ToolCallId; actorSessionId: SessionId; toolName: string; summary: string; fingerprint: string; time: number }): void;
  correctableDenials(rootSessionId: SessionId): DenialCorrectionRow[];
  beginDenialCorrection(input: { rootSessionId: SessionId; deniedCallId: ToolCallId; approvalId: string; idempotencyKey?: string }):
    | { status: "corrected" | "replayed"; row: DenialCorrectionRow } | { status: "not_found" | "used" };
  attachCorrectionNote(input: { rootSessionId: SessionId; approvalId: string; noteSessionId: SessionId; noteInputId: string }): void;
  withdrawDenialCorrection(input: { rootSessionId: SessionId; approvalId: string }): void;
  consumeDenialCorrection(input: { rootSessionId: SessionId; actorSessionId: SessionId; fingerprint: string; callId: ToolCallId }):
    { status: "consumed" | "expired" } | undefined;
}
/** Recent root turns kept per root session; interleaved decisions of older turns still count correctly. */
const TURNS_PER_ROOT = 16;
/** A root turn without any call for this long, and nothing in flight, has ended. */
const TURN_IDLE_MS = 30 * 60_000;
const HUMAN_OPTIONS: readonly HumanApprovalAction[] = Object.freeze(["allow_once", "allow_session", "deny", "deny_with_feedback"]);

/** The MCP runtime's approval surface (design §7.1, `packages/mcp/README.md`). */
export interface McpApprovalRuntime {
  sessionApprovals: { has(target: { rootSessionId: SessionId; identity: string; tool: string }): boolean };
  requestToolApproval(broker: HumanApprovalBroker, request: HumanApprovalRequest,
    target: { server: string; tool: string; identity: string }, signal: AbortSignal): ReturnType<HumanApprovalBroker["request"]>;
}

export interface PermissionCoordinatorOptions {
  /** Human approval queue; absent means no interactive client can decide. */
  broker?: HumanApprovalBroker;
  /**
   * Capabilities of the restricted shell backend. With `writeRoots`, the backend
   * also checks workspace-specific preconditions such as its hard-link scan limit.
   */
  /** Backend probe; `workspaceRoot` runs it on that workspace's volume (second gate, tools sandbox/gate.ts). */
  capabilities?: (options?: { writeRoots?: readonly SandboxWriteTarget[]; workspaceRoot?: string }) => Promise<SandboxCapabilities | undefined>;
  /** Loopback ports the Host itself listens on (egress proxies, runtime HTTP). */
  hostOwnedPorts?: () => Iterable<number>;
  /** `CHILI_HOME`: its state is never opened by a write approval (chili-home-protection.ts). */
  chiliHome?: string;
  /** A managed egress proxy can open leases for `internet` / `lan` increments. */
  egressAvailable?: () => boolean;
  hardDeny?: HardDenyContext;
  /** Lazily resolved MCP runtime: session approvals and the scoped human path for MCP tools. */
  mcp?: () => McpApprovalRuntime | undefined;
  /** Persist the feedback and submit it as the root session's next input (design §6.3). */
  onDenyWithFeedback?: (input: { rootSessionId: SessionId; rootTurnId: TurnId; callId: ToolCallId; feedback: string }) => void | Promise<void>;
  permits?: ExecutionPermitIssuer;
  actionKeys?: ActionKeyer;
  /** Durable correction records; their fingerprints use `correctionKeys` (shared by every Host on the store). */
  corrections?: DenialCorrectionStore;
  correctionKeys?: ActionKeyer;
  createId?: (prefix: string) => string;
  /** How long a reclaim waits for process trees beyond a new boundary (default 15 s). */
  reclaimTimeoutMs?: number;
}

interface RunningLaunch {
  rootSessionId: SessionId;
  profile: RuntimePermissionProfileId;
  controller: AbortController;
  settled: Promise<void>;
  loopbackPorts: readonly number[];
  sessionLoopback: boolean;
  /** Closes the launch's proxy lease and forwarding at once (a timed-out reclaim). */
  forceClose: (() => void)[];
  /** A reclaim was ordered but the tree has not ended yet: every later tightening of the root retries it. */
  pendingCleanup: boolean;
  /** Process groups of the launch's tree, so a Host shutting down can hold its ports until they end. */
  groups: number[];
}

/**
 * A tightening is durable but its reclaim did not finish (design §2.2 step 5):
 * some step failed or a tree did not stop in time. The session is marked
 * "tightening incomplete"; retrying the same change continues the reclaim.
 */
export class PermissionTighteningIncompleteError extends Error {
  override readonly name = "PermissionTighteningIncompleteError";
  constructor(readonly causes: readonly unknown[]) {
    super(`The permission change is recorded, but tightening is incomplete: ${causes.map((cause) => cause instanceof Error ? cause.message : String(cause)).join("; ")} Retry the same change to continue the cleanup.`);
  }
}

/**
 * Runs every reclaim step of a permission change, each even when another fails
 * (MCP servers, foreground and background Bash, proxy leases and forwarding),
 * and reports all failures together as an incomplete tightening.
 */
export async function runReclaimSteps(steps: readonly (() => unknown)[]): Promise<void> {
  const results = await Promise.allSettled(steps.map((step) => Promise.resolve().then(step)));
  const errors = results.flatMap((result) => result.status === "rejected"
    ? result.reason instanceof PermissionTighteningIncompleteError ? [...result.reason.causes] : [result.reason] : []);
  if (errors.length) throw new PermissionTighteningIncompleteError(errors);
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
  private readonly correctionKeys: ActionKeyer;
  /** Which root turns are still running work; only idle turns may be pruned. */
  readonly activity = new TurnActivity();
  readonly breaker = new ReviewDenialBreaker(this.activity);
  private readonly turns = new RootTurnGuards(this.activity);
  private readonly memory = new Map<SessionId, Map<string, RememberedAction>>();
  private readonly pendingInterruptions = new Map<string, Error>();
  private readonly delegatedTurns = new Map<string, TurnId>();
  private readonly launches = new Set<RunningLaunch>();
  private readonly pendingLoopback = new Map<string, { permit: ExecutionPermit; ports: readonly number[] }>();
  private readonly hardDeny: HardDenyContext;

  constructor(private readonly options: PermissionCoordinatorOptions = {}) {
    this.permits = options.permits ?? new ExecutionPermitIssuer();
    this.actionKeys = options.actionKeys ?? new ActionKeyer();
    this.correctionKeys = options.correctionKeys ?? this.actionKeys;
    this.hardDeny = options.hardDeny ?? hostHardDenyContext();
  }

  get hasBroker(): boolean { return this.options.broker !== undefined; }

  /** Issues the one-time permit and remembers approved loopback ports for egress port allocation. */
  issuePermit(grant: Parameters<ExecutionPermitIssuer["issue"]>[0]): ReturnType<ExecutionPermitIssuer["issue"]> {
    const permit = this.permits.issue(grant);
    const ports = grant.approved.network.flatMap((target) => target.kind === "loopback" ? [target.port] : []);
    // Held from approval until the permit lapses unused, or until its process tree has ended.
    if (ports.length) this.pendingLoopback.set(permit.permitId, { permit, ports });
    return permit;
  }

  /**
   * Loopback ports approved to commands that may still reach them: unused
   * permits and running process trees (released only when the tree has ended).
   * The egress manager never allocates a proxy on one (`avoidPorts`).
   */
  activeLoopbackPorts(): number[] {
    const ports = new Set<number>();
    for (const [permitId, pending] of this.pendingLoopback) {
      try { this.permits.assertUsable(pending.permit); } catch { this.pendingLoopback.delete(permitId); continue; }
      for (const port of pending.ports) ports.add(port);
    }
    for (const launch of this.launches) for (const port of launch.loopbackPorts) ports.add(port);
    return [...ports].sort((left, right) => left - right);
  }

  async assess(request: ToolReviewRequest, profile: RuntimePermissionProfileId): Promise<ExecutionAssessment> {
    const workspaceRoot = request.plan?.action.workspaceRoot;
    const capabilities = profile === "full-access" || request.toolName !== "bash" ? undefined
      : await this.options.capabilities?.(workspaceRoot ? { workspaceRoot } : undefined);
    // Every in-process Chili listener registers itself; embedders add external ones (remote control, egress).
    const hostOwnedPorts = new Set([...registeredHostOwnedPorts(), ...(this.options.hostOwnedPorts?.() ?? [])]);
    const breadth = profile !== "full-access" && request.plan?.action.shell
      ? await workspaceBreadth(request.plan.action.workspaceRoot, this.hardDeny) : undefined;
    let assessment = assessExecution(request, { profile, hardDeny: this.hardDeny, hostOwnedPorts,
      ...(this.options.chiliHome ? { chiliHome: this.options.chiliHome } : {}),
      egressAvailable: this.options.egressAvailable?.() ?? false, ...(capabilities ? { capabilities } : {}),
      ...(breadth ? { workspaceBreadth: breadth } : {}) });
    if (assessment.kind === "escalation" && !request.plan?.action.shell && assessment.requested.write.length) {
      // Direct-tool Δ.write: the delegation caps judge the canonical object (a symlink cannot leave them), so a
      // write beyond `extraWrite` is not authorizable, also for a later correction (design §2.1, §6.2).
      if (request.plan) {
        const workspace = await canonicalAbsoluteResourcePath("/", request.plan.action.workspaceRoot);
        const canonical = await Promise.all(assessment.requested.write.map(async (target) => ({ ...target,
          path: await canonicalAbsoluteResourcePath(workspace, target.path) })));
        const refusal = delegatedTargetsRefusal({ network: [], write: canonical }, request.plan.authority.delegation, workspace);
        if (refusal) return { kind: "refused", refusal: "not_authorizable", reason: refusal };
        // A symlink cannot reach agent metadata either.
        const metadata = canonical.map((target) => relative(workspace, target.path).split(sep)[0]).find((first) =>
          first !== undefined && (AGENT_METADATA_DIRECTORIES as readonly string[]).includes(first));
        if (metadata) return { kind: "refused", refusal: "not_authorizable", reason: `Writes cannot open protected agent metadata (${metadata}).` };
        // Nor Chili's own state, wherever a symlink leads (design §4.1, §6.2).
        const state = canonical.map((target) => protectedStateRefusal(target.path, { workspace, ...(this.options.chiliHome ? { chiliHome: this.options.chiliHome } : {}) })).find(Boolean);
        if (state) return { kind: "refused", refusal: "not_authorizable", reason: `Writes cannot open ${state}.` };
      }
      // Bind each target to its current object identity.
      const write = await withObjectIdentities(assessment.requested.write);
      assessment = { ...assessment, requested: { ...assessment.requested, write } };
    }
    // An explicit write inside a protected object (workspace metadata, CHILI_HOME, Git control objects) would
    // reopen it where nested mounts override a read-only parent; it is not authorizable (round 6 §2).
    if (assessment.kind === "escalation" && request.plan?.action.shell && assessment.requested.write.length) {
      const inside = await protectedWriteTargetRefusal(request.plan.action.workspaceRoot, assessment.requested.write, this.options.chiliHome).catch(() => undefined);
      if (inside) return { kind: "refused", refusal: "not_authorizable", reason: inside };
    }
    if (assessment.kind === "escalation" && request.plan?.action.shell && capabilities) {
      // Before any card: the backend must accept these exact write roots (for example its hard-link scan limit).
      const scoped = await this.options.capabilities?.({ workspaceRoot: request.plan.action.workspaceRoot, writeRoots: [
        { path: request.plan.action.workspaceRoot, kind: "tree", origin: "workspace" },
        ...assessment.requested.write.map((target) => ({ ...target, origin: "grant" as const })),
      ] });
      if (!scoped?.available) {
        assessment = { kind: "refused", refusal: "backend_unavailable", reason: `Bash is unavailable for these write roots: ${scoped?.disabledReason ?? "the backend refused them"}. The user can switch this session to Full Access.` };
      }
    }
    // A Git config write may move hooks or include files: cards and the reviewer say so (design §4.1).
    if (assessment.kind === "escalation" && request.plan && assessment.requested.write.length) {
      const configs = new Set(await gitConfigWriteTargets(request.plan.action.workspaceRoot, assessment.requested.write).catch(() => []));
      if (configs.size) {
        const marked = assessment.grants.map((grant) => grant.kind === "write" && [...configs].some((path) => grant.label.endsWith(path))
          ? { ...grant, label: `${grant.label}（${GIT_CONFIG_GRANT_NOTE}）` } : grant);
        assessment = { ...assessment, grants: marked };
      }
    }
    // A human "allow for this session" on an MCP tool changes its policy for the root session.
    if (assessment.kind === "escalation" && assessment.mcp && request.plan && this.options.mcp?.()?.sessionApprovals.has({
      rootSessionId: request.plan.identity.rootSessionId, identity: assessment.mcp.identity, tool: assessment.mcp.tool,
    })) return { kind: "sandboxed", reason: "The user allowed this MCP tool for this session." };
    return assessment;
  }

  /**
   * Remember the root turn of an admitted `agent_spawn` / `agent_send`, keyed by
   * the child input it creates, so the child inherits it explicitly (design §6.3).
   */
  recordDelegation(plan: ExecutionPlan): void {
    const { toolName, input } = plan.action;
    const { actorSessionId, callId, rootTurnId } = plan.identity;
    let child: { sessionId: SessionId; submissionId: string } | undefined;
    if (toolName === "agent_spawn") child = delegatedAgentInput("spawn", actorSessionId, callId);
    else if (toolName === "agent_send" && input && typeof input === "object" && typeof (input as { agentId?: unknown }).agentId === "string") {
      child = delegatedAgentInput("send", actorSessionId, callId, (input as { agentId: string }).agentId as SessionId);
    }
    if (!child) return;
    this.delegatedTurns.set(`${child.sessionId}\0${child.submissionId}`, rootTurnId);
    if (this.delegatedTurns.size > MAX_DELEGATED_TURNS) this.delegatedTurns.delete(this.delegatedTurns.keys().next().value!);
  }

  inheritedRootTurn(sessionId: SessionId, submissionId: string): TurnId | undefined {
    return this.delegatedTurns.get(`${sessionId}\0${submissionId}`);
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

  recall(plan: ExecutionPlan, settings: { revision: number; globalRevision?: number }, increments?: PermissionTargets): boolean {
    const entry = this.memory.get(plan.identity.rootSessionId)?.get(this.actionKeys.keyFor(plan, increments));
    return entry !== undefined && entry.actorSessionId === plan.identity.actorSessionId
      && entry.revision === settings.revision && entry.globalRevision === settings.globalRevision;
  }

  remember(plan: ExecutionPlan, settings: { revision: number; globalRevision?: number }, increments?: PermissionTargets): void {
    const root = plan.identity.rootSessionId;
    const entries = this.memory.get(root) ?? new Map<string, RememberedAction>();
    entries.set(this.actionKeys.keyFor(plan, increments), {
      actorSessionId: plan.identity.actorSessionId, revision: settings.revision,
      ...(settings.globalRevision === undefined ? {} : { globalRevision: settings.globalRevision }),
    });
    this.memory.set(root, entries);
  }

  /**
   * Registers a running command so a later tightening can end it (design §2.2
   * step 5). The returned signal aborts the launch; call `end` when it settles.
   */
  beginLaunch(input: { rootSessionId: SessionId; profile: RuntimePermissionProfileId; rootTurnId?: TurnId; permitId?: string }): {
    signal: AbortSignal; end(): void; useSessionLoopback(): void; onForceClose(close: () => void, group?: number): void } {
    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    // The permit's loopback ports now belong to this process tree until it has ended.
    const pending = input.permitId ? this.pendingLoopback.get(input.permitId) : undefined;
    if (input.permitId) this.pendingLoopback.delete(input.permitId);
    const launch: RunningLaunch = { rootSessionId: input.rootSessionId, profile: input.profile, controller, settled, loopbackPorts: pending?.ports ?? [],
      sessionLoopback: false, forceClose: [], pendingCleanup: false, groups: [] };
    this.launches.add(launch);
    // A running process keeps its root turn alive for the breaker and turn guards.
    const leave = input.rootTurnId ? this.activity.enter(input.rootSessionId, input.rootTurnId) : () => undefined;
    return { signal: controller.signal, end: () => { this.launches.delete(launch); leave(); settle(); },
      useSessionLoopback: () => { launch.sessionLoopback = true; },
      onForceClose: (close, group) => { launch.forceClose.push(close); if (group) launch.groups.push(group); } };
  }

  /**
   * Host shutdown (round 6 §3): ends every running launch, waits until they have
   * all ended or `timeoutMs` passes, and returns the process groups of the trees
   * that did not confirm their end (empty when everything ended).
   */
  async reclaimAll(reason: Error, timeoutMs = this.options.reclaimTimeoutMs ?? 15_000): Promise<{ confirmed: boolean; groups: number[] }> {
    const running = [...this.launches];
    for (const launch of running) { try { launch.controller.abort(reason); } catch { /* Keep reclaiming the others. */ } }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(running.map((launch) => launch.settled)),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); })]);
    clearTimeout(timer);
    const left = running.filter((launch) => this.launches.has(launch));
    for (const launch of left) for (const close of launch.forceClose) { try { close(); } catch { /* Best effort. */ } }
    return { confirmed: left.length === 0, groups: [...new Set(left.flatMap((launch) => launch.groups))] };
  }

  /** Process trees of a root a reclaim ordered but that have not ended yet. */
  pendingCleanup(rootSessionId: SessionId): number {
    return [...this.launches].filter((launch) => launch.rootSessionId === rootSessionId && launch.pendingCleanup).length;
  }

  /** Marks a gate operation of this plan's root turn as in flight until the returned function runs. */
  enterTurn(plan: ExecutionPlan | undefined): () => void {
    return plan ? this.activity.enter(plan.identity.rootSessionId, plan.identity.rootTurnId) : () => undefined;
  }

  /**
   * After a root's mode change is durable: unused permits of the old version are
   * revoked (they would also fail their revision check at spawn), and when Full
   * Access is left (or session loopback is turned off) every process tree launched
   * under it in that root is ended. Every step runs even when an earlier one fails;
   * resolves only after those launches have settled. On timeout their proxy leases
   * and forwarding are cut at once, the trees stay recorded for cleanup, and a
   * later tightening of the root (the retry) continues with them.
   */
  async permissionModeChanged(change: { rootSessionId: SessionId; previous: RuntimePermissionProfileId; next: RuntimePermissionProfileId;
    loopback?: { previous: boolean; next: boolean } }): Promise<void> {
    const errors: unknown[] = [];
    const attempt = (step: () => void): void => { try { step(); } catch (error) { errors.push(error); } };
    const loopbackOff = change.loopback?.previous === true && !change.loopback.next;
    attempt(() => this.permits.revokeRoot(change.rootSessionId, "the permission mode changed"));
    const ending = [...this.launches].filter((launch) => launch.rootSessionId === change.rootSessionId
      && (launch.pendingCleanup || (change.next !== "full-access" && launch.profile === "full-access") || (loopbackOff && launch.sessionLoopback)));
    const reason = new Error(loopbackOff && ending.every((launch) => launch.sessionLoopback)
      ? "Stopped: session loopback was turned off for this conversation, so commands that could reach local services were ended."
      : "Stopped: this conversation left Full Access, so commands started without the sandbox were ended.");
    for (const launch of ending) {
      // A tree left from an earlier unconfirmed reclaim: kill it and cut its forwarding again now.
      if (launch.pendingCleanup) for (const close of launch.forceClose) attempt(close);
      launch.pendingCleanup = true;
      attempt(() => launch.controller.abort(reason));
    }
    // Reported done only once those trees have ended and their forwarding is closed.
    const timeoutMs = this.options.reclaimTimeoutMs ?? 15_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      Promise.all(ending.map((launch) => launch.settled)).then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
    const remaining = timedOut ? ending.filter((launch) => this.launches.has(launch)) : [];
    for (const launch of remaining) for (const close of launch.forceClose) attempt(close);
    if (remaining.length) {
      errors.push(new Error(`${remaining.length} command tree(s) did not stop within ${Math.round(timeoutMs / 1000)} s; their proxy leases and forwarding were closed and they remain recorded for cleanup.`));
    }
    if (errors.length) throw new PermissionTighteningIncompleteError(errors);
  }


  /** A call the complete review model explicitly denied: the only kind the user may correct (design §6.2). */
  recordModelDenial(plan: ExecutionPlan, increments: PermissionTargets): void {
    const store = this.options.corrections;
    if (!store) return;
    const { rootSessionId, actorSessionId, callId } = plan.identity;
    const summary = plan.action.shell ? `${plan.action.shell.command}\n(cwd: ${plan.action.cwd})`
      : JSON.stringify(redactToolInputEnv(plan.action.input)) ?? plan.action.toolName;
    store.recordModelDenial({ rootSessionId, deniedCallId: callId, actorSessionId, toolName: plan.action.toolName,
      summary: summary.slice(0, 4_000), fingerprint: this.correctionKeys.correctionKeyFor(plan, increments), time: Date.now() });
  }

  /**
   * The user approves one model-denied action once (design §6.2). Durably records
   * the one-time fingerprint, linked to the denial and an approval id, and returns
   * the note to put in the actor's context; it never runs the tool. `attachNote`
   * binds the delivered note input, `rollback` undoes the record when the note
   * cannot be delivered, so the two happen together or not at all.
   */
  beginCorrection(rootSessionId: SessionId, callId: string, idempotencyKey?: string):
    | { status: "ready"; actorSessionId: SessionId; approvalId: string; note: string; attachNote(input: { sessionId: SessionId; inputId: string }): void; rollback(): void }
    | { status: "replayed"; actorSessionId: SessionId }
    | { status: "not_found" | "used"; message: string } {
    const store = this.options.corrections;
    const notFound = { status: "not_found" as const, message: "Only a call the automatic reviewer explicitly denied in this conversation can be approved once." };
    if (!store) return notFound;
    const approvalId = `approval_correction_${randomUUID()}`;
    const begun = store.beginDenialCorrection({ rootSessionId, deniedCallId: callId as ToolCallId, approvalId, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) });
    if (!("row" in begun)) {
      return begun.status === "used" ? { status: "used", message: "This denial was already corrected and the approved action has run once." } : notFound;
    }
    if (begun.status === "replayed") return { status: "replayed", actorSessionId: begun.row.actorSessionId };
    const row = begun.row;
    const note = `The user reviewed the automatic reviewer's denial of your ${row.toolName} call ${callId} and approved that exact action once:\n`
      + `${row.summary.slice(0, 2_000)}\n`
      + "Only a call identical in every argument, environment, working directory, justification and requested permission is approved, "
      + "only once and only in this turn; any other call is reviewed as usual. Repeat it only if it is still needed.";
    return { status: "ready", actorSessionId: row.actorSessionId, approvalId, note,
      attachNote: ({ sessionId, inputId }) => store.attachCorrectionNote({ rootSessionId, approvalId, noteSessionId: sessionId, noteInputId: inputId }),
      rollback: () => store.withdrawDenialCorrection({ rootSessionId, approvalId }) };
  }

  /** Model denials of this root conversation that can still be corrected, oldest first. */
  correctableDenials(rootSessionId: SessionId): Array<{ callId: string; actorSessionId: SessionId; toolName: string; summary: string }> {
    return (this.options.corrections?.correctableDenials(rootSessionId) ?? [])
      .map((row) => ({ callId: row.deniedCallId, actorSessionId: row.actorSessionId, toolName: row.toolName, summary: row.summary }));
  }

  /** Atomically consumes the one-time correction for this exact action and actor, while it executes the note, if any. */
  consumeCorrection(plan: ExecutionPlan, increments: PermissionTargets): boolean {
    const store = this.options.corrections;
    if (!store) return false;
    const result = store.consumeDenialCorrection({ rootSessionId: plan.identity.rootSessionId, actorSessionId: plan.identity.actorSessionId,
      fingerprint: this.correctionKeys.correctionKeyFor(plan, increments), callId: plan.identity.callId });
    return result?.status === "consumed";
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
    const mcp = assessment.mcp ? this.options.mcp?.() : undefined;
    if (assessment.mcp && !mcp) return { kind: "denied", reason: "The MCP runtime is not available to record this approval; the call was not run." };
    if (!mcp && this.recall(plan, settings, assessment.requested)) return { kind: "approved", scope: "memory" };
    const broker = this.options.broker;
    if (!broker) {
      return { kind: "denied", reason: "This action needs the user's approval, but no interactive client is connected; it was not run." };
    }
    // The card shows every env override (values of credential-like names masked), then the exact command.
    const shellEnv = plan.action.shell?.envKeys.length ? (plan.action.input as { env?: Record<string, string> }).env : undefined;
    const action = plan.action.shell
      ? [...envCardLines(shellEnv), plan.action.shell.command].join("\n")
      : canonicalJson({ tool: plan.action.toolName, input: redactToolInputEnv(plan.action.input) });
    if (action.length > APPROVAL_LIMITS.actionChars) {
      // A card the user cannot read in full must not be offered (design §2.1 "无法授权").
      return { kind: "denied", reason: `This action is too large to show on an approval card (${action.length} characters; limit ${APPROVAL_LIMITS.actionChars}). Split it into smaller calls.` };
    }
    const approvalId = this.options.createId?.("approval") ?? `approval_${randomUUID()}`;
    const card: HumanApprovalRequest = {
      approvalId,
      rootSessionId: plan.identity.rootSessionId,
      rootTurnId: plan.identity.rootTurnId,
      actorSessionId: plan.identity.actorSessionId,
      ...(plan.identity.actorLabel ? { actorLabel: plan.identity.actorLabel.slice(0, APPROVAL_LIMITS.labelChars) } : {}),
      callId: plan.identity.callId,
      toolName: plan.action.toolName,
      action,
      cwd: plan.action.cwd,
      background: plan.action.shell?.background ?? false,
      ...(plan.authority.justification !== undefined ? { justification: plan.authority.justification } : {}),
      grants: assessment.grants,
      options: HUMAN_OPTIONS,
      planDigest: plan.digest,
    };
    signal?.throwIfAborted();
    const resume = await hooks?.approvalWait?.();
    let resumed = false;
    // Approval re-queues for the dispatch slot; a denial never waits for one.
    const finish = async (reacquire: boolean): Promise<void> => {
      if (resumed) return;
      resumed = true;
      await resume?.({ reacquire });
    };
    let outcome: Awaited<ReturnType<HumanApprovalBroker["request"]>>;
    try {
      const waitSignal = signal ?? new AbortController().signal;
      // MCP calls go through the runtime, which offers allow_always and applies the chosen scope.
      outcome = mcp && assessment.mcp
        ? await mcp.requestToolApproval(broker, card, { server: assessment.mcp.server, tool: assessment.mcp.tool, identity: assessment.mcp.identity }, waitSignal)
        : await broker.request(card, waitSignal);
    } catch (error) {
      await finish(false);
      if (error instanceof HumanApprovalClosedError && !signal?.aborted) {
        return { kind: "denied", reason: `${error.message} The action was not run.` };
      }
      throw error;
    }
    const resolution = this.resolveHuman(plan, assessment.requested, outcome, settings, approvalId, mcp !== undefined);
    if (resolution.kind === "denied") {
      await finish(false);
      // The interruption above aborts this call's own wait signal; the feedback is still delivered.
      if ("feedback" in resolution) {
        try {
          await this.options.onDenyWithFeedback?.({
            rootSessionId: plan.identity.rootSessionId, rootTurnId: plan.identity.rootTurnId, callId: plan.identity.callId, feedback: resolution.feedback,
          });
        } catch { /* The turn is already interrupted; feedback delivery failure cannot authorize anything. */ }
      }
      return { kind: "denied", reason: resolution.reason };
    }
    await finish(!signal?.aborted);
    signal?.throwIfAborted();
    return resolution;
  }

  /** Synchronous: a deny-with-feedback ends the root turn before anything else is scheduled. */
  private resolveHuman(
    plan: ExecutionPlan, increments: PermissionTargets, outcome: Awaited<ReturnType<HumanApprovalBroker["request"]>>,
    settings: { revision: number; globalRevision?: number }, approvalId: string, mcp: boolean,
  ): HumanResolution | { kind: "denied"; reason: string; feedback: string } {
    if (!outcome || typeof outcome !== "object") return { kind: "denied", reason: "The approval client returned an invalid outcome; the action was not run." };
    if (outcome.status === "unavailable") {
      return { kind: "denied", reason: `This action needs the user's approval, but no interactive client can decide (${String(outcome.reason).slice(0, 500)}); it was not run.` };
    }
    const decided = outcome.status === "decided" ? outcome.decision?.action : undefined;
    switch (decided) {
      case "allow_once":
        return { kind: "approved", scope: "once", approvalId };
      case "allow_session":
        if (!mcp) this.remember(plan, settings, increments);
        return { kind: "approved", scope: "session", approvalId };
      case "allow_always":
        // Only MCP cards offer it; the MCP runtime has already persisted the user's choice.
        if (mcp) return { kind: "approved", scope: "session", approvalId };
        return { kind: "denied", reason: "The approval client returned an action this card did not offer; the action was not run." };
      case "deny_with_feedback": {
        const feedback = typeof outcome.decision.feedback === "string" ? outcome.decision.feedback.trim() : "";
        if (!feedback) return { kind: "denied", reason: "The user denied this action." };
        const error = new Error(`The user denied ${plan.action.toolName} and asked for a different approach: ${feedback.slice(0, 4_000)}`);
        // End the root turn now, before this call re-queues for anything: revoke
        // unused permits and stop every nested call that has not started.
        this.permits.revokeRoot(plan.identity.rootSessionId, "the user denied an action with feedback");
        this.interruptRootTurn(plan.identity.rootSessionId, plan.identity.rootTurnId, error);
        return { kind: "denied", reason: `${error.message} This turn was stopped.`, feedback };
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
  private readonly turns = new Map<string, { consecutive: number; recent: boolean[]; triggered: boolean; seen: Set<string> }>();

  constructor(private readonly activity = new TurnActivity()) {}

  /** Atomic per `(rootSessionId, rootTurnId)`; a decision id is counted once. */
  record(rootSessionId: SessionId, rootTurnId: TurnId, decisionId: string, denied: boolean): { trip: boolean; consecutive: number; recentDenials: number } {
    const key = turnKey(rootSessionId, rootTurnId);
    let state = this.turns.get(key);
    if (!state) {
      state = { consecutive: 0, recent: [], triggered: false, seen: new Set() };
      this.turns.set(key, state);
      pruneTurns(this.turns, rootSessionId, this.activity);
    }
    this.activity.touch(rootSessionId, rootTurnId);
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
  private readonly turns = new Map<string, { guards: Set<ToolReviewFailureGuard>; interrupted?: Error }>();

  constructor(private readonly activity: TurnActivity) {}

  track(rootSessionId: SessionId, rootTurnId: TurnId, guard: ToolReviewFailureGuard): Error | undefined {
    const state = this.state(rootSessionId, rootTurnId);
    state.guards.add(guard);
    if (state.interrupted) guard.interrupt(state.interrupted);
    return state.interrupted;
  }

  interrupt(rootSessionId: SessionId, rootTurnId: TurnId, error: Error): void {
    const state = this.state(rootSessionId, rootTurnId);
    state.interrupted ??= error;
    for (const guard of state.guards) guard.interrupt(state.interrupted);
  }

  private state(rootSessionId: SessionId, rootTurnId: TurnId) {
    const key = turnKey(rootSessionId, rootTurnId);
    let state = this.turns.get(key);
    if (!state) {
      state = { guards: new Set() };
      this.turns.set(key, state);
      pruneTurns(this.turns, rootSessionId, this.activity);
    }
    this.activity.touch(rootSessionId, rootTurnId);
    return state;
  }
}

/**
 * Activity of root turns: in-flight gate operations and running launches, plus
 * the time of the last call. A turn with work in flight, or used recently by
 * any of its calls or sub-agents, is active.
 */
export class TurnActivity {
  private readonly turns = new Map<string, { inFlight: number; last: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  touch(rootSessionId: SessionId, rootTurnId: TurnId): void {
    const key = turnKey(rootSessionId, rootTurnId);
    const state = this.turns.get(key) ?? { inFlight: 0, last: 0 };
    state.last = this.now();
    this.turns.set(key, state);
  }

  enter(rootSessionId: SessionId, rootTurnId: TurnId): () => void {
    this.touch(rootSessionId, rootTurnId);
    const state = this.turns.get(turnKey(rootSessionId, rootTurnId))!;
    state.inFlight++;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      state.inFlight--;
      state.last = this.now();
    };
  }

  isActive(key: string): boolean {
    const state = this.turns.get(key);
    return state !== undefined && (state.inFlight > 0 || this.now() - state.last < TURN_IDLE_MS);
  }

  forget(key: string): void {
    const state = this.turns.get(key);
    if (state && state.inFlight === 0) this.turns.delete(key);
  }
}

/** Prune only ended (idle) turns of one root beyond the newest few; active turns are never evicted. */
function pruneTurns(turns: Map<string, unknown>, rootSessionId: SessionId, activity: TurnActivity): void {
  const prefix = `${rootSessionId}\0`;
  const keys = [...turns.keys()].filter((key) => key.startsWith(prefix));
  let excess = keys.length - TURNS_PER_ROOT;
  for (const key of keys) {
    if (excess <= 0) break;
    if (activity.isActive(key)) continue;
    turns.delete(key);
    activity.forget(key);
    excess--;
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

function turnKey(rootSessionId: SessionId, rootTurnId: TurnId): string {
  return `${rootSessionId}\0${rootTurnId}`;
}
