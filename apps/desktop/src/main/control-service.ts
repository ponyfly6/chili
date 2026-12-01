import type { DesktopPromptImage } from "../shared/prompt-images.js";
import {
  normalizeSessionTitle, parseUserInputAnswers, parseUserInputQuestions,
  type ConversationPage, type ChiliEvent, type PendingUserInputRequest, type UserInputQuestion, type RuntimeInputQueue, type SessionId,
} from "@chili/protocol";
import { resolve } from "node:path";
import { conversationDisplayEvents, reduceRuntimeEvents, ReplayableRuntimeEventWindowAccumulator, RuntimeHttpError } from "@chili/sdk";
import type {
  RuntimeAgentRecord,
  RuntimeClient,
  RuntimePendingApprovalRequest,
  RuntimeSessionEventWindow,
  RuntimeSessionSummary,
} from "@chili/sdk";
import type {
  DesktopApprovalResolveResult,
  DesktopCreateSessionResult,
  DesktopCreateSessionStage,
  DesktopRequest,
  DesktopResponse,
  DesktopSessionConfig,
  DesktopState,
  SendMode,
} from "../shared/contracts.js";
import { safeDesktopErrorMessage } from "../shared/safe-error.js";
import { DetachedProcessGroupRegistry } from "./detached-process-group-registry.js";
import { desktopDiff } from "./git-diff.js";
import { listProjectDirectory } from "./project-directory.js";
import { readDesktopResult } from "./result-reader.js";
import { issueResultPreview } from "./result-preview-protocol.js";
import type { SidecarManager } from "./sidecar-manager.js";
import { projectRendererRuntimeEvent } from "./renderer-event-projection.js";
import { DesktopApprovalPresence } from "./approval-presence.js";

/**
 * Mis-denial correction (design §6.2) is being added to the SDK in parallel;
 * the desktop detects it instead of assuming it.
 */
interface CorrectionCapableClient {
  correctDeniedCall?(input: { rootSessionId: SessionId; callId: string; idempotencyKey?: string; signal?: AbortSignal }): Promise<unknown>;
}

const APPROVAL_CONFLICT_MESSAGE = "该审批已被处理或已关闭";
const APPROVAL_CLOSED_MESSAGE = "该审批已关闭";

interface BusySessionState {
  controlEpoch: number;
  sidecarGeneration: number;
  awaitingTurnStart: boolean;
  baselineEventIds: Set<string>;
}

interface ClientLease {
  client: RuntimeClient;
  controlEpoch: number;
  sidecarGeneration: number;
  signal: AbortSignal;
  readTimeoutMs: number;
  /** Read-only budget shared by remote membership and send preflight; never aborts a write. */
  readDeadlineAt?: number;
}

export interface DesktopControlServiceOptions {
  sidecar: SidecarManager;
  selectWorkspace(): Promise<string | undefined>;
  persistWorkspace(workspace: string): Promise<void>;
  emitQueue(sessionId: string, count: number): void;
  onError(error: Error): void;
  processGroups?: DetachedProcessGroupRegistry;
  /** Test/embedding override may shorten, but never extend, the five-second read bound. */
  controlReadTimeoutMs?: number;
  approvalPresence?: DesktopApprovalPresence;
}

/** Main-process-only scope; its client lease is deliberately not exposed. */
export interface DesktopRemoteControlScope {
  readonly workspace: string;
  readonly signal: AbortSignal;
}

export type DesktopRemoteControlRequest = Extract<DesktopRequest, {
  type: "sessions.list" | "session.snapshot" | "session.send" | "session.stop";
}> | { type: "session.answerInput"; sessionId: string; inputId: string; answers: Record<string, string[]> };

type DesktopRemoteMutationRequest = Extract<DesktopRemoteControlRequest, { type: "session.send" | "session.stop" | "session.answerInput" }>;

export interface DesktopRemoteInputRequest {
  id: string;
  createdAt: number;
  questions: UserInputQuestion[];
}

export const REMOTE_INPUT_LIMITS = Object.freeze({ requests: 3, requestBytes: 12 * 1024, totalBytes: 24 * 1024 });

/**
 * Only first-party request_user_input prompts are phone-answerable. MCP elicitation
 * and unknown/truncated provenance stay on desktop. This is a source allowlist,
 * not a claim that arbitrary model-written question text is free of secrets.
 * Never truncate a question: the answer must refer to exactly what was shown.
 */
export function projectRemoteInputRequests(
  inputs: readonly PendingUserInputRequest[], events: readonly ChiliEvent[], sessionId: string,
): DesktopRemoteInputRequest[] {
  const result: DesktopRemoteInputRequest[] = [];
  let totalBytes = 2;
  for (const input of inputs) {
    if (result.length >= REMOTE_INPUT_LIMITS.requests) break;
    if (String(input.sessionId) !== sessionId || !/^userinput_[A-Za-z0-9._:-]{1,118}$/u.test(String(input.id))
      || !Number.isSafeInteger(input.createdAt) || input.createdAt < 0) continue;
    const tool = events.find((event) => event.type === "tool.call_started" && String(event.sessionId) === sessionId
      && event.payload.callId === input.callId && event.payload.toolName === "request_user_input");
    const requested = events.find((event) => event.type === "user_input.requested" && String(event.sessionId) === sessionId
      && event.payload.inputId === input.id && event.payload.callId === input.callId);
    if (!tool || !requested) continue;
    try {
      const questions = parseUserInputQuestions(input.questions);
      const item = { id: String(input.id), createdAt: input.createdAt, questions };
      const bytes = Buffer.byteLength(JSON.stringify(item), "utf8");
      if (bytes > REMOTE_INPUT_LIMITS.requestBytes || totalBytes + bytes + 1 > REMOTE_INPUT_LIMITS.totalBytes) continue;
      totalBytes += bytes + 1;
      result.push(item);
    } catch { /* Malformed or extended input forms require the desktop. */ }
  }
  return result;
}

/** Internal input to the separate remote whitelist projector, never a wire response. */
export interface DesktopRemoteRootSnapshot {
  session: RuntimeSessionSummary;
  events: ChiliEvent[];
  queuedCount: number;
  deliveryUnknown: boolean;
  needsDesktop: { input: boolean };
  inputRequests?: DesktopRemoteInputRequest[];
  truncated: boolean;
}

export type DesktopRemoteControlResponse<Request extends DesktopRemoteControlRequest> =
  Request extends { type: "session.snapshot" } ? DesktopRemoteRootSnapshot
    : Request extends { type: "session.answerInput" } ? { resolved: boolean }
    : Request extends DesktopRequest ? DesktopResponse<Request> : never;

const MAX_PENDING_SENDS_PER_SESSION = 8;
const MAX_PENDING_SENDS_GLOBAL = 64;
const MAX_PENDING_STOPS_PER_SESSION = 2;
const MAX_PENDING_STOPS_GLOBAL = 16;
type SessionActorAdmission = "internal" | "send" | "stop";

export class DesktopControlService {
  private readonly inputQueues = new Map<string, RuntimeInputQueue>();
  private readonly busySessions = new Map<string, BusySessionState>();
  private readonly sessionActors = new Map<string, Promise<void>>();
  private workspaceActor: Promise<void> = Promise.resolve();
  private readonly observedEventIds = new Map<string, Set<string>>();
  private readonly remoteDeliveryUnknown = new Set<string>();
  /** Holds the desktop's interactive approval presence per root conversation. */
  private readonly approvalPresence: DesktopApprovalPresence;
  /** Root conversations listed by this sidecar; only these gain presence from observed work. */
  private readonly knownRoots = new Set<string>();
  private controlEpoch = 0;
  private controlEpochController = new AbortController();
  private switchingWorkspace = false;
  private workspaceSelectionsPending = 0;
  private closing = false;
  private pendingSendOperations = 0;
  private pendingStopOperations = 0;
  private readonly pendingSendsBySession = new Map<string, number>();
  private readonly pendingStopsBySession = new Map<string, number>();
  private readonly mainProcessGroups: DetachedProcessGroupRegistry;
  private mainProcessContainment: Promise<void> | undefined;
  private readonly controlReadTimeoutMs: number;
  private hydratedGeneration: number | undefined;
  private readonly remoteScopes = new WeakMap<DesktopRemoteControlScope, {
    lease: ClientLease;
    controller: AbortController;
    source: string;
    sessions: Map<string, Set<string>>;
    revokedSources: Set<string>;
  }>();

  constructor(private readonly options: DesktopControlServiceOptions) {
    this.mainProcessGroups = options.processGroups ?? new DetachedProcessGroupRegistry();
    this.approvalPresence = options.approvalPresence ?? new DesktopApprovalPresence();
    this.controlReadTimeoutMs = options.controlReadTimeoutMs ?? 5_000;
    if (!Number.isSafeInteger(this.controlReadTimeoutMs) || this.controlReadTimeoutMs < 1 || this.controlReadTimeoutMs > 5_000) {
      throw new TypeError("Control read timeout must be between 1 and 5000 milliseconds");
    }
  }

  async invoke<Request extends DesktopRequest>(request: Request): Promise<DesktopResponse<Request>> {
    if (this.closing) {
      const fallback = this.closingResponse(request);
      if (fallback !== undefined) return fallback as DesktopResponse<Request>;
      throw new Error("Desktop is closing");
    }
    try {
      const response = await this.dispatch(request);
      return response as DesktopResponse<Request>;
    } catch (error) {
      const fallback = this.closingResponse(request);
      if (fallback !== undefined) return fallback as DesktopResponse<Request>;
      throw error;
    }
  }

  captureRemoteControlScope(): DesktopRemoteControlScope {
    if (this.switchingWorkspace || this.workspaceSelectionsPending > 0) {
      throw new Error("Workspace selection is in progress");
    }
    const lease = this.captureClientLease();
    this.assertClientLease(lease);
    const controller = new AbortController();
    const signal = AbortSignal.any([lease.signal, controller.signal]);
    const scope = Object.freeze({ workspace: this.requireWorkspace(), signal });
    this.remoteScopes.set(scope, { lease: { ...lease, signal }, controller, source: `remote:${crypto.randomUUID()}`, sessions: new Map(), revokedSources: new Set() });
    return scope;
  }

  assertRemoteControlScope(scope: DesktopRemoteControlScope): void {
    const lease = this.remoteScopes.get(scope)?.lease;
    if (!lease || this.workspaceSelectionsPending > 0 || this.requireWorkspace() !== scope.workspace) {
      throw new Error("Remote control workspace is no longer available; pair again on desktop");
    }
    this.assertClientLease(lease);
  }

  revokeRemoteControlScope(scope: DesktopRemoteControlScope): Promise<void> {
    const state = this.remoteScopes.get(scope);
    state?.controller.abort(new Error("Remote control was disabled"));
    if (!state) return Promise.resolve();
    return this.revokeRemoteSources(state, [...state.sessions.keys()]).then(() => {
      this.remoteScopes.delete(scope);
    });
  }

  revokeRemoteControlDevice(scope: DesktopRemoteControlScope, deviceId: string): Promise<void> {
    const state = this.remoteScopes.get(scope);
    if (!state) return Promise.resolve();
    return this.revokeRemoteSources(state, [`${state.source}:${deviceId}`]);
  }

  private async revokeRemoteSources(
    state: { lease: ClientLease; sessions: Map<string, Set<string>>; revokedSources: Set<string> },
    sources: string[],
  ): Promise<void> {
    for (const source of sources) state.revokedSources.add(source);
    const results = await Promise.allSettled(sources.flatMap((source) =>
      [...(state.sessions.get(source) ?? [])].map(async (sessionId) => {
        const queue = await state.lease.client.cancelInputsFromSource({ sessionId: sessionId as SessionId, source });
        if (this.isCurrentEpoch(state.lease.controlEpoch, state.lease.sidecarGeneration)) this.observeInputQueue(queue);
      })));
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    for (const source of sources) state.sessions.delete(source);
  }

  /**
   * Every remote operation resolves membership using the original workspace lease.
   * Mutations share the local window's service actors and runtime write paths.
   * Snapshot reads never enter those actors or fetch child Agent session contents.
   */
  async invokeRemoteControl<Request extends DesktopRemoteControlRequest>(
    request: Request,
    scope: DesktopRemoteControlScope,
    signal?: AbortSignal,
    submissionId?: string,
    deviceId?: string,
  ): Promise<DesktopRemoteControlResponse<Request>> {
    this.assertRemoteControlScope(scope);
    const scopedLease = this.remoteScopes.get(scope)!.lease;
    const lease = signal ? { ...scopedLease, signal: AbortSignal.any([scopedLease.signal, signal]) } : scopedLease;
    this.assertClientLease(lease);
    if (request.type === "session.send" || request.type === "session.stop" || request.type === "session.answerInput") {
      return await this.invokeRemoteMutation(request, scope, lease, submissionId, deviceId) as DesktopRemoteControlResponse<Request>;
    }
    const sessions = await this.readRemoteSessions(scope, lease);
    if (request.type === "sessions.list") {
      const query = request.query?.trim().toLowerCase();
      return sessions.filter((session) => {
        if (request.status && request.status !== "all" && request.status !== session.status) return false;
        return !query || [String(session.id), session.title]
          .some((value) => value?.toLowerCase().includes(query));
      }) as DesktopRemoteControlResponse<Request>;
    }
    const session = sessions.find((candidate) => String(candidate.id) === request.sessionId);
    if (!session) throw new Error("Task is not available for remote control in this workspace");
    if (request.type === "session.snapshot") {
      const result = await this.remoteRootSnapshot(session, lease);
      this.assertRemoteControlScope(scope);
      this.assertClientLease(lease);
      return result as DesktopRemoteControlResponse<Request>;
    }
    throw new Error("Operation is not available for remote control");
  }

  private async readRemoteSessions(scope: DesktopRemoteControlScope, lease: ClientLease): Promise<RuntimeSessionSummary[]> {
    const sessions = await boundedControlRead(lease, (signal) => lease.client.listSessions({ signal }));
    this.assertRemoteControlScope(scope);
    this.assertClientLease(lease);
    return sessions.filter((session) => !isChildAgentSession(session) && resolve(session.cwd) === resolve(scope.workspace));
  }

  private async invokeRemoteMutation(
    request: DesktopRemoteMutationRequest,
    scope: DesktopRemoteControlScope,
    lease: ClientLease,
    submissionId?: string,
    deviceId?: string,
  ): Promise<DesktopRemoteControlResponse<DesktopRemoteMutationRequest>> {
    // Reserve capacity and actor order before the first await. Membership reads
    // may finish out of order; local and remote writes must not do so.
    const releaseAdmission = this.admitSessionOperation(request.sessionId, request.type === "session.stop" ? "stop" : "send");
    try {
      const readLease = { ...lease, readDeadlineAt: performance.now() + lease.readTimeoutMs };
      const membership = this.readRemoteSessions(scope, readLease);
      // This read can reject while an earlier real write still owns the actor.
      // Observe it immediately, but propagate its error when this slot runs.
      void membership.catch(() => undefined);
      const result = await this.withSessionActor(request.sessionId, async () => {
        const sessions = await membership;
        this.assertRemoteControlScope(scope);
        this.assertClientLease(lease);
        const session = sessions.find((candidate) => String(candidate.id) === request.sessionId);
        if (!session) throw new Error("Task is not available for remote control in this workspace");
        if (session.status !== "active") throw new Error("Archived tasks cannot be controlled remotely");
        const remote = this.remoteScopes.get(scope)!;
        const source = deviceId ? `${remote.source}:${deviceId}` : remote.source;
        if (remote.revokedSources.has(source)) throw new Error("Remote device authorization was revoked");
        if (request.type === "session.send") {
          const sessions = remote.sessions.get(source) ?? new Set<string>();
          sessions.add(request.sessionId);
          remote.sessions.set(source, sessions);
        }
        // send's remaining preflight uses the same read budget. Neither this
        // budget nor waiting for an earlier write expires an authorized Stop.
        if (request.type === "session.send") return this.send(request.sessionId, request.text, request.mode, readLease, source, submissionId);
        if (request.type === "session.stop") return this.stop(request.sessionId, lease);
        // Re-read inside the actor: a stale phone snapshot never authorizes an answer.
        const snapshot = await this.remoteRootSnapshot(session, readLease);
        const pending = snapshot.inputRequests?.find((input) => input.id === request.inputId);
        if (!pending) throw new Error("Input is no longer available for phone answers; refresh or return to desktop");
        const answers = parseUserInputAnswers(request.answers, pending.questions);
        for (const question of pending.questions) {
          const values = answers[question.id]!;
          if (new Set(values).size !== values.length || (question.options.length > 0
            && values.some((value) => !question.options.some((option) => option.label === value)))) {
            throw new Error("Choose only the offered input options");
          }
        }
        this.assertRemoteControlScope(scope);
        this.assertClientLease(lease);
        if (remote.revokedSources.has(source)) throw new Error("Remote device authorization was revoked");
        return this.resolveUserInput(request.inputId, answers, lease);
      });
      this.assertRemoteControlScope(scope);
      this.assertClientLease(lease);
      return result;
    } finally {
      releaseAdmission?.();
    }
  }

  private async remoteRootSnapshot(
    session: RuntimeSessionSummary,
    lease: ClientLease,
  ): Promise<DesktopRemoteRootSnapshot> {
    const sessionId = session.id;
    const [eventWindow, inputs, queue] = await boundedControlRead(lease, (signal) => Promise.all([
      (async () => {
        if (lease.client.sessionEventWindow) {
          return lease.client.sessionEventWindow({ sessionId, limit: 5_000, signal });
        }
        const events = await lease.client.sessionEvents({ sessionId, limit: 5_000, signal });
        return { events, truncated: false };
      })(),
      lease.client.listUserInputs({ sessionId, signal }),
      lease.client.inputQueue({ sessionId, signal }),
    ]));
    this.assertClientLease(lease);
    const inputRequests = projectRemoteInputRequests(inputs, eventWindow.events, String(sessionId));
    return {
      session,
      events: eventWindow.events,
      queuedCount: queue.pendingCount,
      deliveryUnknown: this.remoteDeliveryUnknown.has(String(sessionId)),
      needsDesktop: {
        input: inputs.length > inputRequests.length,
      },
      inputRequests,
      truncated: eventWindow.truncated,
    };
  }

  beginShutdown(): void {
    if (this.closing) return;
    this.closing = true;
    this.remoteDeliveryUnknown.clear();
    this.approvalPresence.reset();
    this.controlEpochController.abort(new Error("Desktop is closing"));
    this.mainProcessContainment = this.mainProcessGroups.close();
    void this.mainProcessContainment.catch(() => undefined);
  }

  containMainProcesses(): Promise<void> {
    this.beginShutdown();
    return this.mainProcessContainment ?? this.mainProcessGroups.close();
  }

  close(): Promise<void> {
    return this.containMainProcesses();
  }

  forceContainGitProcessGroups(): void {
    this.beginShutdown();
    this.mainProcessGroups.forceKillAll();
  }

  activeGitProcessGroupIdsForSmoke(): readonly number[] {
    return this.mainProcessGroups.activeProcessGroupIds();
  }

  observeEvent(event: ChiliEvent, sidecarGeneration: number): void {
    if (this.closing || sidecarGeneration !== this.options.sidecar.currentGeneration()) return;
    this.approvalPresence.observe(event);
    if (event.type === "approval.requested" && event.payload.card && event.payload.revision !== undefined) {
      // A card can race an idle heartbeat on a different HTTP connection.
      const lease = this.tryCaptureClientLease(this.controlEpoch, sidecarGeneration);
      if (lease) this.holdApprovalPresence(event.payload.card.rootSessionId, lease);
    }
    const sessionId = event.sessionId;
    if (!sessionId) return;
    const controlEpoch = this.controlEpoch;
    void this.withSessionActor(sessionId, async () => {
      if (!this.isCurrentEpoch(controlEpoch, sidecarGeneration)) return;
      this.recordObservedEvent(sessionId, event.id);
      if (event.type === "session.input_queue_changed") {
        this.observeInputQueue(event.payload);
        return;
      }
      const current = this.busySessions.get(sessionId);
      if ((event.type === "turn.started" || (event.type === "session.status_changed" && event.payload.status === "running"))
        && this.knownRoots.has(sessionId)) {
        // Work started elsewhere (a phone, a queued input) still needs someone to answer its cards.
        const lease = this.tryCaptureClientLease(controlEpoch, sidecarGeneration);
        if (lease) this.holdApprovalPresence(sessionId, lease);
      }
      if (event.type === "turn.started") {
        if (!current || !current.baselineEventIds.has(event.id)) {
          this.busySessions.set(sessionId, {
            controlEpoch,
            sidecarGeneration,
            awaitingTurnStart: false,
            baselineEventIds: new Set(this.observedEventIds.get(sessionId)),
          });
        }
        return;
      }
      if (event.type !== "session.status_changed") return;
      if (
        event.payload.status === "running"
        || event.payload.status === "waiting_for_approval"
        || event.payload.status === "cancelling"
      ) {
        if (!current) {
          this.busySessions.set(sessionId, {
            controlEpoch,
            sidecarGeneration,
            awaitingTurnStart: false,
            baselineEventIds: new Set(this.observedEventIds.get(sessionId)),
          });
        }
        return;
      }
      if (current?.awaitingTurnStart && current.baselineEventIds.has(event.id)) return;
      this.busySessions.delete(sessionId);

    });
  }

  observeState(state: DesktopState, sidecarGeneration: number): void {
    if (this.closing) return;
    if (state.sidecar.phase !== "healthy") { this.hydratedGeneration = undefined; return; }
    if (this.hydratedGeneration === sidecarGeneration) return;
    const lease = this.tryCaptureClientLease(this.controlEpoch, sidecarGeneration);
    if (!lease) return;
    this.hydratedGeneration = sidecarGeneration;
    void boundedControlRead(lease, (signal) => lease.client.listSessions({ signal })).then(async (sessions) => {
      for (const session of sessions) {
        if (isChildAgentSession(session) || session.status !== "active") continue;
        this.knownRoots.add(String(session.id));
        const queue = await boundedControlRead(lease, (signal) => lease.client.inputQueue({ sessionId: session.id, signal }));
        this.assertClientLease(lease);
        this.observeInputQueue(queue);
      }
    }).catch((error: unknown) => { if (this.isClientLeaseCurrent(lease)) this.options.onError(error instanceof Error ? error : new Error(String(error))); });
  }

  private observeInputQueue(queue: RuntimeInputQueue): void {
    const previous = this.inputQueues.get(queue.sessionId);
    if (previous && previous.revision >= queue.revision) return;
    this.inputQueues.set(queue.sessionId, queue);
    this.updateQueueCount(queue.sessionId, queue.pendingCount);
  }

  clearQueues(): void {
    this.hydratedGeneration = undefined;
    this.approvalPresence.reset();
    this.knownRoots.clear();
    for (const sessionId of this.inputQueues.keys()) this.updateQueueCount(sessionId, 0);
    this.inputQueues.clear();
    this.busySessions.clear();
    this.observedEventIds.clear();
    this.remoteDeliveryUnknown.clear();
  }

  private clearSessionQueue(sessionId: string): void {
    this.inputQueues.delete(sessionId);
    this.updateQueueCount(sessionId, 0);
  }

  private closingResponse(request: DesktopRequest): unknown {
    if (!this.closing) return undefined;
    if (request.type === "app.state") return this.options.sidecar.state();
    if (request.type === "sessions.list") return [];
    if (request.type === "session.snapshot" || request.type === "session.resume") {
      return {
        sessionId: request.sessionId,
        events: [],
        agents: [],
        pendingApprovals: [],
        pendingInputs: [],
        truncated: true,
        warning: "Desktop is closing; the live snapshot was released.",
      };
    }
    if (request.type === "diff.get") {
      return { scope: request.scope, text: "Desktop is closing.", truncated: false };
    }
    return undefined;
  }

  private async dispatch(request: DesktopRequest): Promise<unknown> {
    if (request.type === "session.selection") {
      this.approvalPresence.select(request.sessionId);
      return true;
    }
    if (request.type === "app.state") return this.options.sidecar.state();
    if (request.type === "workspace.select") {
      this.workspaceSelectionsPending += 1;
      try {
        return await this.withWorkspaceActor(() => this.selectWorkspace());
      } finally {
        this.workspaceSelectionsPending -= 1;
      }
    }

    if (this.workspaceSelectionsPending > 0) throw new Error("Workspace selection is in progress");

    if (request.type === "project.listDirectory") {
      const workspace = this.requireWorkspace();
      const listing = await listProjectDirectory(workspace, request.path);
      if (this.closing || this.requireWorkspace() !== workspace) throw new Error("File tree project is no longer selected");
      return listing;
    }

    if (request.type === "result.read") {
      const workspace = this.requireWorkspace();
      const result = await readDesktopResult(workspace, request.path);
      if (this.closing || this.requireWorkspace() !== workspace) throw new Error("Result project is no longer selected");
      return result.status === "ready" && result.kind === "html"
        ? { ...result, previewUrl: issueResultPreview(workspace, result.path, result.content) }
        : result;
    }

    if (request.type === "sessions.list") {
      const lease = this.captureClientLease();
      const sessions = await boundedControlRead(lease, (signal) => lease.client.listSessions({ signal }));
      this.assertClientLease(lease);
      for (const session of sessions) {
        if (!isChildAgentSession(session) && session.status === "active") this.knownRoots.add(String(session.id));
      }
      const query = request.query?.trim().toLowerCase();
      return sessions.filter((session) => {
        if (isChildAgentSession(session)) return false;
        if (request.status && request.status !== "all" && session.status !== request.status) return false;
        if (!query) return true;
        return [String(session.id), session.title, session.preview, session.cwd]
          .some((candidate) => candidate?.toLowerCase().includes(query));
      });
    }
    if (request.type === "sessions.create") {
      return this.withWorkspaceActor(() => this.createConfiguredSession(request));
    }
    if (request.type === "models.list") {
      const lease = this.captureClientLease();
      const models = await lease.client.listModels(request.provider ? { provider: request.provider } : {});
      this.assertClientLease(lease);
      return models;
    }
    if (request.type === "providers.list") {
      const lease = this.captureClientLease();
      const providers = await lease.client.listProviders({ signal: lease.signal });
      this.assertClientLease(lease);
      return providers;
    }
    if (request.type === "providers.change") {
      const lease = this.captureClientLease();
      const { change } = request;
      const signal = lease.signal;
      if (change.action === "credential.set") await lease.client.setProviderCredential({ id: change.id, apiKey: change.apiKey, signal });
      else if (change.action === "credential.delete") await lease.client.deleteProviderCredential({ id: change.id, signal });
      else if (change.action === "create") await lease.client.createProvider({ ...change.provider, signal });
      else if (change.action === "update") await lease.client.updateProvider({ ...change.provider, signal });
      else await lease.client.deleteProvider({ id: change.id, signal });
      const providers = await lease.client.listProviders({ signal });
      this.assertClientLease(lease);
      return providers;
    }
    if (request.type === "providers.discover") {
      const lease = this.captureClientLease();
      const discovered = await lease.client.discoverProviderModels({ ...request.discovery, signal: lease.signal });
      this.assertClientLease(lease);
      return discovered;
    }
    if (request.type === "session.snapshot") {
      return this.sessionSnapshot(request.sessionId as SessionId, this.captureClientLease());
    }
    if (request.type === "session.stats" || request.type === "conversation.outline" || request.type === "conversation.page" || request.type === "conversation.message" || request.type === "conversation.content" || request.type === "conversation.tools") {
      const lease = this.captureClientLease();
      const sessionId = request.sessionId as SessionId;
      const common = { sessionId, ...(request.targetSessionId ? { targetSessionId: request.targetSessionId } : {}) };
      const result = await boundedControlRead<DesktopResponse<typeof request>>(lease, (signal) => {
        if (request.type === "session.stats" && lease.client.sessionStats) return lease.client.sessionStats({ ...common, signal });
        if (request.type === "conversation.outline" && lease.client.conversationOutline) return lease.client.conversationOutline({ ...common, signal });
        if (request.type === "conversation.page" && lease.client.conversationPage) {
          const page = lease.client.conversationPage({
            ...common, signal,
            ...(request.beforeMessageId ? { beforeMessageId: request.beforeMessageId } : {}),
            ...(request.throughMessageId ? { throughMessageId: request.throughMessageId } : {}),
          });
          return request.throughMessageId ? page.then(fitDesktopJumpPage) : page;
        }
        if (request.type === "conversation.message" && lease.client.historyMessage) return lease.client.historyMessage({ ...common, signal, messageId: request.messageId, ...(request.partOffset !== undefined ? { partOffset: request.partOffset } : {}) });
        if (request.type === "conversation.content" && lease.client.historyContent) return lease.client.historyContent({ ...common, signal, kind: request.kind, id: request.id, field: request.field, ...(request.offset !== undefined ? { offset: request.offset } : {}) });
        if (request.type === "conversation.tools" && lease.client.historyTools) return lease.client.historyTools({ ...common, signal, parentCallId: request.parentCallId, ...(request.afterToolId ? { afterToolId: request.afterToolId } : {}) });
        throw new Error("Message history is unavailable");
      });
      this.assertClientLease(lease);
      return result;
    }
    if (request.type === "session.history") {
      const lease = this.captureClientLease();
      if (!lease.client.sessionEventWindow) throw new Error("This runtime does not support paged history");
      const history = await boundedControlRead(lease, (signal) => lease.client.sessionEventWindow!({
        sessionId: request.sessionId as SessionId, limit: 500, history: true, signal,
        ...(request.beforeEventId ? { beforeEventId: request.beforeEventId } : {}),
      }));
      this.assertClientLease(lease);
      if (history.events.some((event) => event.sessionId !== request.sessionId)) {
        throw new Error("History belongs to a different session");
      }
      return {
        sessionId: request.sessionId,
        events: history.events.flatMap((event) => {
          const projected = projectRendererRuntimeEvent(event);
          return projected ? [projected] : [];
        }),
        agents: [], pendingApprovals: [], pendingInputs: [],
        ...(history.truncated ? { truncated: true } : {}),
        ...(history.warning ? { warning: history.warning } : {}),
        ...(history.nextBeforeEventId ? { nextBeforeEventId: history.nextBeforeEventId } : {}),
      };
    }
    if (request.type === "agent.send" || request.type === "agent.stop" || request.type === "agent.resume") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.agentId, async () => {
        this.assertClientLease(lease);
        const target = { sessionId: request.sessionId as SessionId, agentId: request.agentId, signal: lease.signal };
        const result = request.type === "agent.stop" ? await lease.client.stopAgent(target)
          : await this.withApprovalWork(request.sessionId, lease, () => request.type === "agent.send"
            ? lease.client.sendAgent({ ...target, text: request.text, ...(request.mode === undefined ? {} : { mode: request.mode }) })
            : lease.client.resumeAgent(target));
        this.assertClientLease(lease);
        return result;
      });
    }
    if (request.type === "session.open") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        const sessions = await boundedControlRead(lease, (signal) => lease.client.listSessions({ signal }));
        this.assertClientLease(lease);
        const session = sessions.find((candidate) => String(candidate.id) === request.sessionId);
        if (!session) throw new Error(`Saved task not found: ${request.sessionId}`);
        if (isChildAgentSession(session)) throw new Error("Use Agent controls to open a child Agent");
        const sessionId = request.sessionId as SessionId;
        if (session.status === "active") {
          this.knownRoots.add(request.sessionId);
          await lease.client.openSession(sessionId, lease.signal);
          this.assertClientLease(lease);
          this.holdApprovalPresence(request.sessionId, lease);
        }
        return this.sessionSnapshot(sessionId, lease);
      });
    }
    if (request.type === "session.resume") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        const sessions = await lease.client.listSessions();
        this.assertClientLease(lease);
        const session = sessions.find((candidate) => String(candidate.id) === request.sessionId);
        if (!session) throw new Error(`Saved task not found: ${request.sessionId}`);
        if (isChildAgentSession(session)) throw new Error("Use Agent controls to resume a child Agent");
        if (session.status !== "active") throw new Error("Archived tasks cannot be resumed");
        const sessionId = request.sessionId as SessionId;
        this.knownRoots.add(request.sessionId);
        await lease.client.openSession(sessionId, lease.signal);
        this.assertClientLease(lease);
        // Resumed work may ask for approval at once; be attached before it starts.
        const queue = await this.withApprovalWork(request.sessionId, lease,
          () => lease.client.resumeInputs({ sessionId, signal: lease.signal }));
        this.assertClientLease(lease);
        this.observeInputQueue(queue);
        return this.sessionSnapshot(sessionId, lease);
      });
    }
    if (request.type === "session.rename") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        const renamed = await lease.client.renameSession({
          sessionId: request.sessionId as SessionId,
          title: normalizeSessionTitle(request.title),
          signal: lease.signal,
        });
        this.assertClientLease(lease);
        return renamed;
      });
    }
    if (request.type === "session.fork") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        if (await this.isBusy(request.sessionId, lease)) throw new Error("会话正在处理，停止后才能分叉");
        const forked = await lease.client.forkSession({ renderer: "desktop", sessionId: request.sessionId as SessionId, signal: lease.signal });
        this.assertClientLease(lease);
        return forked;
      });
    }
    if (request.type === "session.archive") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        if (await this.isBusy(request.sessionId, lease)) {
          throw new Error("Stop the current run before archiving this task");
        }
        const sessionId = request.sessionId as SessionId;
        await lease.client.archiveSession(sessionId);
        this.assertClientLease(lease);
        this.approvalPresence.release(request.sessionId);
        this.knownRoots.delete(request.sessionId);
        this.clearSessionQueue(request.sessionId);
        this.busySessions.delete(request.sessionId);
        return { archived: true };
      });
    }
    if (request.type === "session.delete") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        if (await this.isBusy(request.sessionId, lease)) {
          throw new Error("Stop the current run before deleting this task");
        }
        await lease.client.deleteSession(request.sessionId as SessionId);
        this.assertClientLease(lease);
        this.approvalPresence.release(request.sessionId);
        this.knownRoots.delete(request.sessionId);
        this.clearSessionQueue(request.sessionId);
        this.busySessions.delete(request.sessionId);
        this.observedEventIds.delete(request.sessionId);
        this.remoteDeliveryUnknown.delete(request.sessionId);
        return { deleted: true };
      });
    }
    if (request.type === "session.config.get") {
      const lease = this.captureClientLease();
      const sessionId = request.sessionId as SessionId;
      const [model, permission, delegation, mcp] = await boundedControlRead(lease, (signal) => Promise.all([
        lease.client.getModelConfig({ sessionId, signal }),
        lease.client.getSessionPermissions({ sessionId, signal }),
        lease.client.getDelegationConfig({ sessionId, signal }),
        lease.client.mcpStatus({ sessionId, signal }),
      ]));
      this.assertClientLease(lease);
      return { model, permission, delegation, mcp } satisfies DesktopSessionConfig;
    }
    if (request.type === "session.model.set") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        const config = await lease.client.setModel({
          sessionId: request.sessionId as SessionId,
          modelSelection: request.modelSelection,
          signal: lease.signal,
        });
        this.assertClientLease(lease);
        return config;
      });
    }
    if (request.type === "session.reasoning.set") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        const config = await lease.client.setReasoning({
          sessionId: request.sessionId as SessionId,
          reasoningLevel: request.reasoningLevel,
          signal: lease.signal,
        });
        this.assertClientLease(lease);
        return config;
      });
    }
    if (request.type === "session.service-tier.set") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        const config = await lease.client.setServiceTier({
          sessionId: request.sessionId as SessionId,
          serviceTier: request.serviceTier,
          signal: lease.signal,
        });
        this.assertClientLease(lease);
        return config;
      });
    }
    if (request.type === "permissions.notice.consume") {
      const lease = this.captureClientLease();
      return lease.client.consumePermissionMigrationNotice({ signal: lease.signal });
    }
    if (request.type === "permissions.get") {
      const lease = this.captureClientLease();
      const config = await lease.client.getPermissionDefaults({ signal: lease.signal });
      this.assertClientLease(lease);
      return config;
    }
    if (request.type === "permissions.set") {
      return this.withWorkspaceActor(async () => {
        const lease = this.captureClientLease();
        if (request.expectedRevision === undefined) throw new Error("Upgrade the client to submit a versioned permission update.");
        const mutation = {
          profile: request.profile, expectedRevision: request.expectedRevision,
          idempotencyKey: request.idempotencyKey ?? crypto.randomUUID(), signal: lease.signal,
        };
        const config = request.sessionId
          ? await lease.client.setSessionPermissions({ ...mutation, sessionId: request.sessionId as SessionId })
          : await lease.client.setPermissionDefaults({
            ...mutation,
            ...(request.classifier ? { classifier: request.classifier } : {}),
            ...(request.reviewInstructions !== undefined ? { reviewInstructions: request.reviewInstructions } : {}),
            ...(request.reviewerModel !== undefined ? { reviewerModel: request.reviewerModel } : {}),
          });
        this.assertClientLease(lease);
        return config;
      });
    }
    if (request.type === "permissions.session-loopback.set") {
      return this.withWorkspaceActor(async () => {
        const lease = this.captureClientLease();
        // Off resolves only after the commands that relied on it have been stopped.
        const config = await lease.client.setSessionPermissions({ sessionId: request.sessionId as SessionId, allowSessionLoopback: request.enabled,
          expectedRevision: request.expectedRevision, idempotencyKey: request.idempotencyKey ?? crypto.randomUUID(), signal: lease.signal });
        this.assertClientLease(lease);
        return config;
      });
    }
    if (request.type === "session.delegation.get") {
      const lease = this.captureClientLease();
      const config = await lease.client.getDelegationConfig({
        sessionId: request.sessionId as SessionId,
        signal: lease.signal,
      });
      this.assertClientLease(lease);
      return config;
    }
    if (request.type === "session.delegation.set") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        const config = await lease.client.setDelegationPolicy({
          sessionId: request.sessionId as SessionId,
          policy: request.policy,
          signal: lease.signal,
        });
        this.assertClientLease(lease);
        return config;
      });
    }
    if (request.type === "mcp.status") {
      const lease = this.captureClientLease();
      const status = await lease.client.mcpStatus({
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId as SessionId } : {}),
        signal: lease.signal,
      });
      this.assertClientLease(lease);
      return status;
    }
    if (request.type === "mcp.reload") {
      const run = async () => {
        const lease = this.captureClientLease();
        const result = await lease.client.reloadMcp({
          ...(request.sessionId !== undefined ? { sessionId: request.sessionId as SessionId } : {}),
          signal: lease.signal,
        });
        this.assertClientLease(lease);
        return result;
      };
      return request.sessionId ? this.withSessionActor(request.sessionId, run) : this.withWorkspaceActor(run);
    }
    if (request.type === "mcp.connect" || request.type === "mcp.disconnect") {
      const lease = this.captureClientLease();
      const run = async () => {
        this.assertClientLease(lease);
        const input = { server: request.server, ...(request.sessionId ? { sessionId: request.sessionId as SessionId } : {}), signal: lease.signal };
        const result = request.type === "mcp.connect"
          ? await lease.client.connectMcpServer(input)
          : await lease.client.disconnectMcpServer(input);
        this.assertClientLease(lease);
        return {
          name: result.name, status: result.status, enabled: result.enabled,
          ...(result.transport !== undefined ? { transport: result.transport } : {}),
          ...(result.toolCount !== undefined ? { toolCount: result.toolCount } : {}),
        };
      };
      return request.sessionId ? this.withSessionActor(request.sessionId, run) : this.withWorkspaceActor(run);
    }
    if (request.type === "session.input.cancel") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, async () => {
        const queue = await lease.client.cancelInput({ sessionId: request.sessionId as SessionId, inputId: request.inputId,
          expectedRevision: request.expectedRevision, signal: lease.signal });
        this.assertClientLease(lease);
        this.observeInputQueue(queue);
        return queue;
      });
    }
    if (request.type === "session.send") {
      const lease = this.captureClientLease();
      return this.withSessionActor(
        request.sessionId,
        () => this.send(request.sessionId, request.text, request.mode, lease, "local", request.submissionId, request.images),
        "send",
      );
    }
    if (request.type === "session.stop") {
      const lease = this.captureClientLease();
      return this.withSessionActor(request.sessionId, () => this.stop(request.sessionId, lease), "stop");
    }
    if (request.type === "user-input.resolve") {
      const lease = this.captureClientLease();
      return this.resolveUserInput(request.inputId, request.answers, lease);
    }
    if (request.type === "approval.resolve") {
      // Not serialized behind sends: a decision must never wait for an unrelated write.
      return this.resolveApproval(request, this.captureClientLease());
    }
    if (request.type === "tool-call.correct") {
      const lease = this.captureClientLease();
      const correct = (lease.client as CorrectionCapableClient).correctDeniedCall;
      if (typeof correct !== "function") throw new Error("当前运行时不支持纠正误拒，请升级 Chili");
      await correct.call(lease.client, { rootSessionId: request.rootSessionId as SessionId, callId: request.callId,
        idempotencyKey: request.idempotencyKey, signal: lease.signal });
      this.assertClientLease(lease);
      return { status: "recorded" };
    }
    if (request.type === "process.stop") {
      const lease = this.captureClientLease();
      const result = await lease.client.stopProcess({ sessionId: request.sessionId as SessionId, processId: request.processId, signal: lease.signal });
      this.assertClientLease(lease);
      return { stopped: result.stopped };
    }
    if (request.type === "runtime.features") {
      const lease = this.captureClientLease();
      return { correctDeniedCall: typeof (lease.client as CorrectionCapableClient).correctDeniedCall === "function" };
    }
    if (request.type === "diff.get") {
      const lease = this.captureClientLease();
      const result = await desktopDiff({
        scope: request.scope,
        workspace: this.requireWorkspace(),
        sessionId: request.sessionId,
        ...(request.turnId ? { turnId: request.turnId } : {}),
        client: lease.client,
        signal: lease.signal,
        processGroups: this.mainProcessGroups,
        ...(request.scope === "workspace" && process.platform !== "win32"
          ? { gitSupervisor: await this.options.sidecar.gitSupervisorLaunch() } : {}),
      });
      this.assertClientLease(lease);
      return result;
    }
    throw new Error("Unsupported desktop request");
  }

  /** Shared local/remote write; runtime atomically consumes the pending input once. */
  private async resolveUserInput(inputId: string, answers: Record<string, string[]>, lease: ClientLease): Promise<{ resolved: boolean }> {
    this.assertClientLease(lease);
    const result = await lease.client.resolveUserInput({ inputId: inputId as never, answers, signal: lease.signal });
    this.assertClientLease(lease);
    return { resolved: result.resolved };
  }

  /** Shared by every card button; the host consumes each approval at most once. */
  private async resolveApproval(
    request: Extract<DesktopRequest, { type: "approval.resolve" }>,
    lease: ClientLease,
  ): Promise<DesktopApprovalResolveResult> {
    this.assertClientLease(lease);
    if (typeof lease.client.resolveApproval !== "function") throw new Error("当前运行时不支持审批，请升级 Chili");
    try {
      const result = await lease.client.resolveApproval({
        rootSessionId: request.rootSessionId as SessionId,
        approvalId: request.approvalId,
        revision: request.revision,
        action: request.action,
        ...(request.feedback === undefined ? {} : { feedback: request.feedback }),
        idempotencyKey: request.idempotencyKey,
        signal: lease.signal,
      });
      this.assertClientLease(lease);
      return { status: result.status, decision: result.decision };
    } catch (error) {
      if (error instanceof RuntimeHttpError && error.status === 409) return { status: "conflict", message: APPROVAL_CONFLICT_MESSAGE };
      if (error instanceof RuntimeHttpError && error.status === 404) return { status: "not_found", message: APPROVAL_CLOSED_MESSAGE };
      throw error;
    }
  }

  private withApprovalWork<T>(sessionId: string, lease: ClientLease, submit: () => Promise<T>): Promise<T> {
    this.assertClientLease(lease);
    return this.approvalPresence.withWork(lease.client, sessionId, () => {
      this.assertClientLease(lease);
      return submit();
    });
  }

  private holdApprovalPresence(sessionId: string, lease: ClientLease): void {
    if (this.isClientLeaseCurrent(lease)) void this.approvalPresence.ensure(lease.client, sessionId, false);
  }

  private async createConfiguredSession(
    request: Extract<DesktopRequest, { type: "sessions.create" }>,
  ): Promise<DesktopCreateSessionResult> {
    const normalizedTitle = request.title === undefined
      ? undefined
      : normalizeSessionTitle(request.title);
    const lease = this.captureClientLease();
    const cwd = this.requireWorkspace();
    const created = await lease.client.createSession({ cwd, renderer: "desktop", signal: lease.signal, ...(request.permissionProfile ? { permissionProfile: request.permissionProfile } : {}) });
    this.assertClientLease(lease);
    const sessionId = created.sessionId;
    let stage: DesktopCreateSessionStage = "rename";
    const partial = (
      error: unknown,
      launchMayHaveCommitted = false,
    ): DesktopCreateSessionResult => {
      return {
        sessionId: String(sessionId),
        status: "partial",
        startState: launchMayHaveCommitted ? "unknown" : "not_started",
        started: false,
        failure: {
          stage,
          message: safeDesktopErrorMessage(error),
          ...(launchMayHaveCommitted ? { launchMayHaveCommitted: true } : {}),
        },
      };
    };

    try {
      if (normalizedTitle !== undefined) {
        stage = "rename";
        await lease.client.renameSession({ sessionId, title: normalizedTitle, signal: lease.signal });
        this.assertClientLease(lease);
      }
      if (request.modelSelection !== undefined) {
        stage = "model";
        await lease.client.setModel({ sessionId, modelSelection: request.modelSelection, signal: lease.signal });
        this.assertClientLease(lease);
      }
      if (request.reasoningLevel !== undefined) {
        stage = "reasoning";
        await lease.client.setReasoning({ sessionId, reasoningLevel: request.reasoningLevel, signal: lease.signal });
        this.assertClientLease(lease);
      }
      if (request.serviceTier !== undefined) {
        stage = "service_tier";
        await lease.client.setServiceTier({ sessionId, serviceTier: request.serviceTier, signal: lease.signal });
        this.assertClientLease(lease);
      }
      if (request.delegationPolicy !== undefined) {
        stage = "delegation";
        await lease.client.setDelegationPolicy({ sessionId, policy: request.delegationPolicy, signal: lease.signal });
        this.assertClientLease(lease);
      }
    } catch (error) {
      return partial(error);
    }

    this.knownRoots.add(String(sessionId));
    if (request.prompt !== undefined || request.images?.length) {
      stage = "prompt";
      try {
        await this.withApprovalWork(sessionId, lease, () => lease.client.submitPromptAsync({ sessionId, renderer: "desktop",
          text: request.prompt ?? "", ...(request.images ? { images: request.images } : {}), signal: lease.signal }));
        this.assertClientLease(lease);
        this.markOptimisticBusy(String(sessionId), lease);
        return { sessionId: String(sessionId), status: "started", startState: "started", started: true };
      } catch (error) {
        return partial(error, true);
      }
    }

    return { sessionId: String(sessionId), status: "created", startState: "not_started", started: false };
  }

  private async selectWorkspace(): Promise<DesktopState> {
    const selectionEpoch = this.controlEpoch;
    const selectionSignal = this.controlEpochController.signal;
    if (this.closing || selectionSignal.aborted) throw new Error("Desktop is closing");
    const workspace = await this.options.selectWorkspace();
    if (this.closing) throw new Error("Desktop is closing");
    if (selectionSignal.aborted || selectionEpoch !== this.controlEpoch) {
      throw new Error("Workspace changed while the selection dialog was open");
    }
    if (!workspace) return this.options.sidecar.state();
    this.switchingWorkspace = true;
    try {
      await this.options.sidecar.switchWorkspace(workspace, async () => {
        this.controlEpochController.abort(new Error("Workspace changed"));
        this.controlEpoch += 1;
        this.controlEpochController = new AbortController();
        if (!await this.drainSessionActorsWithin(2_000)) {
          this.options.onError(new Error("Timed out draining requests from the previous workspace"));
        }
        this.clearQueues();
      });
      if (this.closing) throw new Error("Desktop is closing");
      const selected = this.options.sidecar.currentWorkspace();
      if (selected) await this.options.persistWorkspace(selected);
      return this.options.sidecar.state();
    } finally {
      this.switchingWorkspace = false;
    }
  }

  private async sessionSnapshot(sessionId: SessionId, lease: ClientLease): Promise<{
    sessionId: string;
    events: ChiliEvent[];
    agents: RuntimeAgentRecord[];
    pendingApprovals: RuntimePendingApprovalRequest[];
    pendingInputs: SessionControlSnapshot["inputs"];
    truncated?: boolean;
    warning?: string;
    inputQueue?: RuntimeInputQueue;
  }> {
    if (lease.client.conversationPage) {
      const inputQueue = await boundedControlRead(lease, (signal) => lease.client.inputQueue({ sessionId, signal }));
      this.assertClientLease(lease);
      const [state, page, agents, [pendingApprovals, pendingInputs]] = await Promise.all([
        boundedControlRead(lease, (signal) => lease.client.eventSnapshot({ sessionId, controlsOnly: true, signal })),
        boundedControlRead(lease, (signal) => lease.client.conversationPage!({ sessionId, signal })),
        boundedControlRead(lease, (signal) => lease.client.listAgents({ sessionId, signal })).catch(async (error: unknown): Promise<RuntimeAgentRecord[]> => {
          if (error instanceof RuntimeHttpError && error.status === 403) {
            // Archived roots cannot use Agent control, but their stored hierarchy
            // still provides read-only entry points into each child's history.
            const sessions = await boundedControlRead(lease, (signal) => lease.client.listSessions({ signal }));
            if (sessions.find((session) => session.id === sessionId)?.status !== "archived") return [];
            const descendants: RuntimeAgentRecord[] = [];
            const parents = new Set<string>([sessionId]);
            for (const parent of parents) for (const child of sessions) {
              if (child.agent?.parentSessionId !== parent || parents.has(child.id)) continue;
              parents.add(child.id);
              descendants.push({ agentId: child.id, parentAgentId: parent, name: child.agent.name, path: child.agent.path, state: "idle" });
            }
            return descendants;
          }
          throw error;
        }),
        (async () => {
          const approvals = await boundedControlRead(lease, (signal) => lease.client.listPendingApprovals?.({ signal }) ?? Promise.resolve([]));
          const inputs = await boundedControlRead(lease, (signal) => lease.client.pendingUserInputs({ signal }));
          return [approvals, inputs] as const;
        })(),
      ]);
      this.assertClientLease(lease);
      if (page.sessionId !== sessionId || state.events.some((event) => event.sessionId && event.sessionId !== sessionId)) throw new Error("History belongs to another session");
      this.observeInputQueue(inputQueue);
      const allowed = new Set([String(sessionId), ...agents.map((agent) => agent.agentId)]);
      return { sessionId, events: [...conversationDisplayEvents(page), ...state.events].flatMap((event) => { const projected = projectRendererRuntimeEvent(event); return projected ? [projected] : []; }), agents,
        pendingApprovals: pendingApprovals.filter((item) => (item.sessionId && allowed.has(item.sessionId))
          || (item.rootSessionId ?? item.card?.rootSessionId) === sessionId),
        pendingInputs: pendingInputs.filter((item) => allowed.has(item.sessionId)), inputQueue };
    }
    let inputQueue = await boundedControlRead(lease, (signal) => lease.client.inputQueue({ sessionId, signal }));
    this.assertClientLease(lease);
    this.observeInputQueue(inputQueue);
    // The queue read above verifies the root's runtime admission. Child identities
    // cannot call scoped snapshot endpoints, but the workspace recovery snapshot
    // legally includes their live prefixes. Capture it once before durable reads
    // so later commits supersede prefixes, then use only authorized hierarchy rows.
    const activeSnapshot = typeof lease.client.eventSnapshot === "function"
      ? await lease.client.eventSnapshot({ signal: lease.signal })
      : undefined;
    this.assertClientLease(lease);
    const activeEventsBySession = new Map<string, ChiliEvent[]>();
    for (const event of activeSnapshot?.events ?? []) {
      if (!event.sessionId || (event.type !== "message.created" && event.type !== "message.part_stream_snapshot")) continue;
      const scoped = activeEventsBySession.get(event.sessionId) ?? [];
      scoped.push(event);
      activeEventsBySession.set(event.sessionId, scoped);
    }
    const pendingSessionIds: SessionId[] = [sessionId];
    const discoveredSessionIds = new Set<string>([sessionId]);
    const sessionOrder = new Map<string, number>([[sessionId, 0]]);
    let nextSessionOrder = 1;
    const limiter = createAsyncLimiter(SNAPSHOT_FETCH_CONCURRENCY);
    const agents = new BoundedUniqueRows<RuntimeAgentRecord>(SNAPSHOT_AGENT_LIMIT, SNAPSHOT_AGENT_BYTES);
    const inputs = new BoundedUniqueRows<SessionControlSnapshot["inputs"][number]>(
      SNAPSHOT_INPUT_LIMIT,
      SNAPSHOT_INPUT_BYTES,
    );
    const approvals = new BoundedUniqueRows<RuntimePendingApprovalRequest>(
      SNAPSHOT_APPROVAL_LIMIT,
      SNAPSHOT_APPROVAL_BYTES,
    );
    const warnings = new Set<string>();
    const events = new ReplayableRuntimeEventWindowAccumulator({
      maxEvents: SNAPSHOT_EVENT_LIMIT,
      maxBytes: SNAPSHOT_EVENT_BYTES,
      maxSources: MAX_DESCENDANT_SESSIONS,
      preserveTransientEvents: true,
    });

    while (pendingSessionIds.length > 0) {
      const batch = pendingSessionIds.splice(0, SNAPSHOT_SESSION_BATCH);
      const snapshots = await Promise.all(batch.map(async (candidate): Promise<SessionControlSnapshot> => {
        const [eventWindow, sessionAgents, pendingInputs] = await Promise.all([
          limiter(async () => {
            const activeEvents = activeEventsBySession.get(candidate) ?? [];
            if (lease.client.sessionEventWindow) {
              const history = await lease.client.sessionEventWindow({
                sessionId: candidate,
                limit: 5_000,
                signal: lease.signal,
              });
              return withActiveMessageParts(history, activeEvents);
            }
            const sessionEvents = await lease.client.sessionEvents({
              sessionId: candidate,
              limit: 5_000,
              signal: lease.signal,
            });
            const approvalWindow = lease.client.pendingApprovalWindow
              ? await lease.client.pendingApprovalWindow({ sessionId: candidate, signal: lease.signal })
              : typeof lease.client.listPendingApprovals === "function"
                ? {
                    approvals: await lease.client.listPendingApprovals({ sessionId: candidate, signal: lease.signal }),
                    truncated: false,
                  }
                : { approvals: [], truncated: false };
            return withActiveMessageParts({
              events: sessionEvents,
              pendingApprovals: approvalWindow.approvals,
              truncated: false,
              bytes: jsonByteLength(sessionEvents),
              pinnedEventIds: [],
              approvalsTruncated: approvalWindow.truncated,
            }, activeEvents);
          }),
          candidate === sessionId ? limiter(async () => {
            try {
              // The root's authorized listing already includes the entire hierarchy.
              return await lease.client.listAgents({ sessionId, signal: lease.signal });
            } catch (error) {
              if (!(error instanceof RuntimeHttpError) || error.status !== 403) throw error;
              // Archived roots retain readable history, but have no active Agent controls.
              warnings.add("Agent controls are unavailable for this session");
              return [];
            }
          }) : Promise.resolve([]),
          limiter(() => lease.client.listUserInputs({ sessionId: candidate, signal: lease.signal })),
        ]);
        return {
          sessionId: candidate,
          events: eventWindow.events,
          eventPinnedIds: eventWindow.pinnedEventIds,
          eventsTruncated: eventWindow.truncated,
          pendingApprovals: eventWindow.pendingApprovals,
          approvalsTruncated: "approvalsTruncated" in eventWindow && eventWindow.approvalsTruncated === true,
          agents: sessionAgents,
          inputs: pendingInputs,
        };
      }));
      this.assertClientLease(lease);

      for (const snapshot of snapshots) {
        for (const childSessionId of descendantSessionIds(snapshot)) {
          if (discoveredSessionIds.has(childSessionId)) continue;
          if (discoveredSessionIds.size >= MAX_DESCENDANT_SESSIONS) {
            warnings.add(`session traversal reached the ${MAX_DESCENDANT_SESSIONS} descendant limit`);
            continue;
          }
          discoveredSessionIds.add(childSessionId);
          sessionOrder.set(childSessionId, nextSessionOrder);
          nextSessionOrder += 1;
          pendingSessionIds.push(childSessionId as SessionId);
        }

        const sourceOrder = sessionOrder.get(String(snapshot.sessionId));
        if (sourceOrder === undefined) throw new Error(`Missing snapshot source order for ${String(snapshot.sessionId)}`);
        events.addSource(snapshot.events, {
          sourceOrder,
          pinnedEventIds: snapshot.eventPinnedIds,
        });
        if (snapshot.eventsTruncated) warnings.add("timeline events exceeded their desktop snapshot budget");
        if (agents.add(snapshot.agents)) warnings.add("Agent rows exceeded their desktop snapshot budget");
        if (approvals.add(snapshot.pendingApprovals)) {
          warnings.add("pending approvals exceeded their desktop snapshot budget");
        }
        if (snapshot.approvalsTruncated) warnings.add("pending approvals were truncated by the sidecar");
        if (inputs.add(snapshot.inputs)) warnings.add("input rows exceeded their desktop snapshot budget");
      }

    }

    this.assertClientLease(lease);
    const retainedEvents = events.result();
    for (const event of retainedEvents.events) {
      if (event.type === "session.input_queue_changed" && event.sessionId === sessionId && event.payload.revision > inputQueue.revision) inputQueue = event.payload;
    }
    this.observeInputQueue(inputQueue);
    if (retainedEvents.truncated) warnings.add("timeline events exceeded their desktop snapshot budget");
    const result = {
      sessionId: String(sessionId),
      // Resolve history dependencies and authoritative pins before the display
      // projection. The remaining event IDs and their durable order are unchanged.
      events: retainedEvents.events.flatMap((event) => {
        const projected = projectRendererRuntimeEvent(event);
        return projected ? [projected] : [];
      }),
      inputQueue,
      agents: agents.values(),
      pendingApprovals: approvals.values()
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)),
      pendingInputs: inputs.values()
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)),
    };
    if (warnings.size === 0) return result;
    return {
      ...result,
      truncated: true,
      warning: `Large session snapshot truncated: ${[...warnings].join("; ")}.`,
    };
  }

  private async stop(sessionId: string, lease: ClientLease): Promise<{ interrupted: boolean }> {
    this.assertClientLease(lease);
    const result = await lease.client.interruptSession({
      sessionId: sessionId as SessionId, reason: "desktop_stop", signal: lease.signal,
    });
    this.assertClientLease(lease);
    this.remoteDeliveryUnknown.delete(sessionId);
    const queue = await boundedControlRead(lease, (signal) => lease.client.inputQueue({ sessionId: sessionId as SessionId, signal }));
    this.assertClientLease(lease);
    this.observeInputQueue(queue);
    return result;
  }

  private async send(
    sessionId: string, text: string, mode: SendMode | "followup", lease: ClientLease,
    origin: string = "local", submissionId: string = crypto.randomUUID(), images?: DesktopPromptImage[],
  ): Promise<{ status: "accepted" | "queued"; position?: number }> {
    this.assertClientLease(lease);
    // The first out-of-bounds call of this turn must find an interactive client.
    const input = { sessionId: sessionId as SessionId, text, mode, submissionId,
      ...(origin === "local" ? { renderer: "desktop" as const } : {}), ...(images ? { images } : {}), inputSource: origin, signal: lease.signal };
    let accepted;
    try {
      accepted = await this.withApprovalWork(sessionId, lease, () => lease.client.submitPromptAsync(input));
    } catch (error) {
      // The same ID can be safely queried after a lost response. Never invent a
      // replacement ID or put the body in a second, client-owned queue.
      if (error instanceof RuntimeHttpError && error.status < 500) throw error;
      this.assertClientLease(lease);
      const saved = await boundedControlRead(lease, (signal) => lease.client.getInput({ sessionId: input.sessionId, submissionId, signal })).catch(() => undefined);
      this.assertClientLease(lease);
      if (!saved) throw error;
      accepted = { status: "accepted" as const, sessionId: input.sessionId, input: saved,
        queue: await boundedControlRead(lease, (signal) => lease.client.inputQueue({ sessionId: input.sessionId, signal })) };
    }
    this.assertClientLease(lease);
    if (!accepted.input || !accepted.queue) throw new Error("Runtime does not support durable input receipts; restart Chili");
    this.observeInputQueue(accepted.queue);
    if (accepted.input.state === "pending") {
      const position = accepted.queue.items.filter((item) => item.state === "pending").findIndex((item) => item.inputId === accepted.input!.inputId) + 1;
      return { status: "queued", position };
    }
    if (accepted.input.state === "claimed") this.markOptimisticBusy(sessionId, lease);
    return { status: "accepted" };
  }

  private async isBusy(sessionId: string, lease: ClientLease): Promise<boolean> {
    const known = this.busySessions.get(sessionId);
    if (
      known
      && known.controlEpoch === lease.controlEpoch
      && known.sidecarGeneration === lease.sidecarGeneration
    ) return true;
    const events = await boundedControlRead(lease, (signal) => lease.client.sessionEvents({
      sessionId: sessionId as SessionId,
      limit: 5_000,
      signal,
    }));
    this.assertClientLease(lease);
    for (const event of events) this.recordObservedEvent(sessionId, event.id);
    const session = reduceRuntimeEvents(events).sessions[sessionId];
    const busy = session?.status === "running" || session?.status === "waiting_for_approval" || session?.status === "cancelling";
    if (busy) {
      this.busySessions.set(sessionId, {
        controlEpoch: lease.controlEpoch,
        sidecarGeneration: lease.sidecarGeneration,
        awaitingTurnStart: false,
        baselineEventIds: new Set(this.observedEventIds.get(sessionId)),
      });
    }
    return busy;
  }

  private withSessionActor<T>(
    sessionId: string,
    operation: () => Promise<T>,
    admission: SessionActorAdmission = "internal",
  ): Promise<T> {
    const releaseAdmission = this.admitSessionOperation(sessionId, admission);
    const previous = this.sessionActors.get(sessionId) ?? Promise.resolve();
    const operationRun = previous.catch(() => undefined).then(operation);
    const run = releaseAdmission ? operationRun.finally(releaseAdmission) : operationRun;
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.sessionActors.set(sessionId, tail);
    void tail.finally(() => {
      if (this.sessionActors.get(sessionId) === tail) this.sessionActors.delete(sessionId);
    });
    return run;
  }

  private admitSessionOperation(sessionId: string, admission: SessionActorAdmission): (() => void) | undefined {
    if (admission === "internal") return undefined;
    const perSession = admission === "send" ? this.pendingSendsBySession : this.pendingStopsBySession;
    const current = perSession.get(sessionId) ?? 0;
    const perSessionLimit = admission === "send" ? MAX_PENDING_SENDS_PER_SESSION : MAX_PENDING_STOPS_PER_SESSION;
    const global = admission === "send" ? this.pendingSendOperations : this.pendingStopOperations;
    const globalLimit = admission === "send" ? MAX_PENDING_SENDS_GLOBAL : MAX_PENDING_STOPS_GLOBAL;
    if (current >= perSessionLimit || global >= globalLimit) {
      throw new Error(`Too many pending desktop ${admission} operations`);
    }
    perSession.set(sessionId, current + 1);
    if (admission === "send") this.pendingSendOperations += 1;
    else this.pendingStopOperations += 1;
    return () => {
      const remaining = (perSession.get(sessionId) ?? 1) - 1;
      if (remaining > 0) perSession.set(sessionId, remaining);
      else perSession.delete(sessionId);
      if (admission === "send") this.pendingSendOperations -= 1;
      else this.pendingStopOperations -= 1;
    };
  }

  private withWorkspaceActor<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.workspaceActor.catch(() => undefined).then(operation);
    this.workspaceActor = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private captureClientLease(): ClientLease {
    if (this.closing) throw new Error("Desktop is closing");
    const context = this.options.sidecar.getClientContext();
    return {
      client: context.client,
      sidecarGeneration: context.generation,
      controlEpoch: this.controlEpoch,
      signal: this.controlEpochController.signal,
      readTimeoutMs: this.controlReadTimeoutMs,
    };
  }

  private tryCaptureClientLease(controlEpoch: number, sidecarGeneration: number): ClientLease | undefined {
    if (this.closing || !this.isCurrentEpoch(controlEpoch, sidecarGeneration) || this.switchingWorkspace) return undefined;
    try {
      const lease = this.captureClientLease();
      return lease.controlEpoch === controlEpoch && lease.sidecarGeneration === sidecarGeneration
        ? lease
        : undefined;
    } catch {
      return undefined;
    }
  }

  private assertClientLease(lease: ClientLease): void {
    if (!this.isClientLeaseCurrent(lease)) throw new Error("Workspace changed while the request was in progress");
    const current = this.options.sidecar.getClientContext();
    if (current.generation !== lease.sidecarGeneration || current.client !== lease.client) {
      throw new Error("Chili sidecar changed while the request was in progress");
    }
  }

  private isClientLeaseCurrent(lease: ClientLease): boolean {
    return !this.closing
      && !this.switchingWorkspace
      && !lease.signal.aborted
      && lease.controlEpoch === this.controlEpoch
      && lease.sidecarGeneration === this.options.sidecar.currentGeneration();
  }

  private isCurrentEpoch(controlEpoch: number, sidecarGeneration: number): boolean {
    return !this.closing
      && controlEpoch === this.controlEpoch
      && sidecarGeneration === this.options.sidecar.currentGeneration();
  }

  private markOptimisticBusy(sessionId: string, lease: ClientLease): void {
    this.busySessions.set(sessionId, {
      controlEpoch: lease.controlEpoch,
      sidecarGeneration: lease.sidecarGeneration,
      awaitingTurnStart: true,
      baselineEventIds: new Set(this.observedEventIds.get(sessionId)),
    });
  }

  private deleteBusyIfOwned(sessionId: string, lease: ClientLease): void {
    const current = this.busySessions.get(sessionId);
    if (
      current?.controlEpoch === lease.controlEpoch
      && current.sidecarGeneration === lease.sidecarGeneration
    ) this.busySessions.delete(sessionId);
  }

  private async drainSessionActorsWithin(timeoutMs: number): Promise<boolean> {
    const drain = async (): Promise<void> => {
      while (this.sessionActors.size > 0) await Promise.all([...this.sessionActors.values()]);
    };
    return Promise.race([
      drain().then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
  }

  private recordObservedEvent(sessionId: string, eventId: string): void {
    const observed = this.observedEventIds.get(sessionId) ?? new Set<string>();
    observed.add(eventId);
    while (observed.size > 5_000) {
      const oldest = observed.values().next().value;
      if (oldest === undefined) break;
      observed.delete(oldest);
    }
    this.observedEventIds.set(sessionId, observed);
  }

  private updateQueueCount(sessionId: string, count: number): void {
    this.options.sidecar.setQueuedCount(sessionId, count);
    this.options.emitQueue(sessionId, count);
  }

  private requireWorkspace(): string {
    const workspace = this.options.sidecar.currentWorkspace();
    if (!workspace) throw new Error("Select a workspace before using Chili");
    return workspace;
  }
}

const MAX_DESCENDANT_SESSIONS = 512;

/** Slow reads release the actor and cancel HTTP without timing out any mutation. */
function boundedControlRead<Value>(lease: ClientLease, read: (signal: AbortSignal) => Promise<Value>): Promise<Value> {
  const unavailable = (): Error => new Error(
    lease.signal.reason instanceof Error && lease.signal.reason.message === "Workspace changed"
      ? "Workspace changed while the request was in progress"
      : "Desktop control is no longer available",
  );
  if (lease.signal.aborted) return Promise.reject(unavailable());
  const timedOut = (): Error => new Error("Control read timed out; retry or return to desktop");
  const remainingMs = lease.readDeadlineAt === undefined
    ? lease.readTimeoutMs
    : Math.min(lease.readTimeoutMs, lease.readDeadlineAt - performance.now());
  if (remainingMs <= 0) return Promise.reject(timedOut());
  const deadline = new AbortController();
  const signal = AbortSignal.any([lease.signal, deadline.signal]);
  return new Promise((resolveRead, rejectRead) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    const abort = (): void => {
      finish();
      rejectRead(deadline.signal.aborted
        ? timedOut()
        : unavailable());
    };
    const timer = setTimeout(() => {
      deadline.abort();
    }, remainingMs);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      if (signal.aborted) throw unavailable();
      return read(signal);
    }).then((value) => {
      finish();
      resolveRead(value);
    }, (error: unknown) => {
      finish();
      // Promise.all may reject while sibling HTTP reads remain pending. Cancel
      // them after removing our own listener, preserving the original failure.
      deadline.abort();
      rejectRead(error);
    });
  });
}

const SNAPSHOT_FETCH_CONCURRENCY = 6;
const SNAPSHOT_SESSION_BATCH = 6;
const SNAPSHOT_EVENT_LIMIT = 20_000;
const SNAPSHOT_EVENT_BYTES = 4_000_000;
const SNAPSHOT_AGENT_LIMIT = 2_000;
const SNAPSHOT_AGENT_BYTES = 2_000_000;
const SNAPSHOT_APPROVAL_LIMIT = 2_000;
const SNAPSHOT_APPROVAL_BYTES = 1_000_000;
const SNAPSHOT_INPUT_LIMIT = 2_000;
const SNAPSHOT_INPUT_BYTES = 1_000_000;

/** Only durable Agent metadata establishes a child identity. */
function isChildAgentSession(session: RuntimeSessionSummary): boolean {
  return session.agent !== undefined;
}

interface SessionControlSnapshot {
  sessionId: SessionId;
  events: ChiliEvent[];
  eventPinnedIds: string[];
  eventsTruncated: boolean;
  pendingApprovals: RuntimePendingApprovalRequest[];
  approvalsTruncated: boolean;
  agents: RuntimeAgentRecord[];
  inputs: Awaited<ReturnType<import("@chili/sdk").RuntimeClient["listUserInputs"]>>;
}

function withActiveMessageParts<T extends RuntimeSessionEventWindow>(history: T, snapshotEvents: readonly ChiliEvent[]): T {
  const completed = new Set(history.events.flatMap((event) => event.type === "message.part_committed"
    || (event.type === "message.part_added" && (event.payload.part.type === "text" || event.payload.part.type === "reasoning")
      && event.payload.part.completion)
    ? [String(event.payload.part.id)] : []));
  const active = snapshotEvents.filter((event): event is Extract<ChiliEvent, { type: "message.part_stream_snapshot" }> => event.type === "message.part_stream_snapshot"
    && !completed.has(String(event.payload.part.id)));
  if (active.length === 0) return history;
  const messageIds = new Set(history.events.flatMap((event) => event.type === "message.created"
    ? [String(event.payload.messageId)] : []));
  const activeMessageIds = new Set(active.map((event) => String(event.payload.messageId)));
  const anchors = snapshotEvents.filter((event) => event.type === "message.created"
    && activeMessageIds.has(String(event.payload.messageId)) && !messageIds.has(String(event.payload.messageId)));
  const events = [...history.events, ...anchors, ...active];
  return {
    ...history,
    events,
    bytes: jsonByteLength(events),
    pinnedEventIds: [...history.pinnedEventIds, ...active.map((event) => event.id)],
  };
}

function descendantSessionIds(snapshot: SessionControlSnapshot): Set<string> {
  return new Set(snapshot.agents.map((agent) => agent.agentId).filter((agentId) => agentId !== snapshot.sessionId));
}

class BoundedUniqueRows<T extends { id: string } | { agentId: string }> {
  private readonly rows = new Map<string, { value: T; bytes: number }>();
  private bytes = 2;

  constructor(
    private readonly maxRows: number,
    private readonly maxBytes: number,
  ) {}

  add(values: readonly T[]): boolean {
    let truncated = false;
    for (const value of values) {
      const rowBytes = jsonByteLength(value);
      const id = "agentId" in value ? value.agentId : value.id;
      const existing = this.rows.get(id);
      const separatorBytes = !existing && this.rows.size > 0 ? 1 : 0;
      const nextBytes = this.bytes - (existing?.bytes ?? 0) + rowBytes + separatorBytes;
      if ((!existing && this.rows.size >= this.maxRows) || nextBytes > this.maxBytes) {
        truncated = true;
        continue;
      }
      this.rows.set(id, { value, bytes: rowBytes });
      this.bytes = nextBytes;
    }
    return truncated;
  }

  values(): T[] {
    return [...this.rows.values()].map((row) => row.value);
  }
}

/** Tool-heavy jumps can exceed the IPC envelope even with bounded text. Defer parts, preserving every message. */
function fitDesktopJumpPage(page: ConversationPage): ConversationPage {
  const budget = 8_000_000; // Leave headroom for the preload's structural validation budget.
  const sizes = page.messages.map(jsonByteLength);
  if (sizes.reduce((total, size) => total + size, 0) <= budget) return page;
  const perMessage = Math.floor(budget / page.messages.length);
  return { ...page, messages: page.messages.map((message, index) => {
    if (sizes[index]! <= perMessage) return message;
    let bytes = jsonByteLength({ ...message, parts: [] });
    const offset = message.parts.findIndex((part) => {
      bytes += jsonByteLength(part) + 1;
      return bytes > perMessage;
    });
    return offset < 0 ? message : { ...message, parts: message.parts.slice(0, offset), nextPartOffset: offset };
  }) };
}

function jsonByteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

type AsyncLimiter = <T>(operation: () => Promise<T>) => Promise<T>;

function createAsyncLimiter(maxConcurrency: number): AsyncLimiter {
  let active = 0;
  const queued: Array<() => void> = [];
  const advance = (): void => {
    while (active < maxConcurrency) {
      const next = queued.shift();
      if (!next) return;
      active += 1;
      next();
    }
  };
  return <T>(operation: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    queued.push(() => {
      void Promise.resolve()
        .then(operation)
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          advance();
        });
    });
    advance();
  });
}
