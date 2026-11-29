import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHostToolExposure } from "./tool-surface.js";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  AgentControlService,
  DelegationPolicyGate,
  generateSessionTitle,
  LocalSubagentConcurrencyLimiter,
  RuntimeService,
  SingleAgentRuntime,
  SnapshotRecoveryService,
  withModelLifecycle,
  chiliBasePromptFragment,
  hostOwnedPorts as registeredHostOwnedPorts,
  reserveHostOwnedPort,
  foreignHostOwnedPorts,
  holdHostOwnedPorts,
  releaseHostPortHolds,
  resolveChiliMemoryDirectories,
  type ModelRouter,
  type ModelLifecycleHooks,
  type ModelLifecycleOptions,
  type PromptFragment,
  type RuntimePromptFragmentsProvider,
  type RuntimePromptTurnContext,
} from "@chili/core";
import type { ApprovalId, ChiliEvent, ExecutionIdentity, ModelSelection, RuntimeDeniedCallCorrectionResult, RuntimeEvent, RuntimePermissionProfileId, RuntimeSandboxBackendStatus, ServiceTier, SessionId } from "@chili/protocol";
import { compactRuntimeEvent, processNoticeSource } from "@chili/protocol";
import { HostOwnerClaim, ObservableEventStore, SqliteEventStore } from "@chili/store";
import {
  BuiltinToolCatalog,
  createLinuxBwrapBackend,
  createMacOsSeatbeltBackend,
  DeferredApprovalQueue,
  DeferredUserInputQueue,
  DELEGATION_OFF_DENIED_TOOL_NAMES,
  CODING_TOOL_GROUPS,
  FileSystemSnapshotProvider,
  filterToolsByPolicy,
  isToolVisible,
  InMemoryToolRegistry,
  ManagedProcessManager,
  observeProcessGuardianLifecycle,
  withProcessOwner,
  ToolExecutor,
  createApplyPatchTool,
  createActivateSkillTool,
  createAgentSpawnTool,
  createAgentListTool,
  createAgentSendTool,
  createAgentWaitTool,
  createAgentStopTool,
  createAgentResumeTool,
  createBashTool,
  createCodeModeTool,
  createProcessTool,
  createDelegationSetTool,
  createDelegationStatusTool,
  createEditTool,
  createGitApplyPatchTool,
  createGlobTool,
  createGrepTool,
  createMcpResourceReadTool,
  createMcpResourcesListTool,
  createMcpStatusTool,
  createReadFileTool,
  createPresentFileTool,
  createReadImageTool,
  createRequestUserInputTool,
  createToolSearchTool,
  createWriteFileTool,
  ActionKeyer,
  type BashRunner,
  type ExecutionGrant,
  type SandboxBackend,
  type ChiliToolDefinition,
  type DelegationToolController,
  type ToolAccessPolicyResolver,
  type ToolAccessPolicy,
} from "@chili/tools";
import {
  discoverSkills,
  formatAvailableSkillsPrompt,
  formatSkillBodyPrompt,
  listSkillResourceFiles,
  resolveSkillMentions,
  type Skill,
  type SkillMentionDiagnostic,
  type SkillResourceListing,
  type SkillRegistry,
} from "@chili/skills";
import { customProviderConfigPath, ProviderSettings, defaultAuthPath, FileAuthStorage, restoreOpenAIModelSelection } from "@chili/providers";
import { resolveHostExecutionIdentity } from "./identity.js";
import { createFilesystemPromptCommandControl, type PromptCommandControl } from "@chili/commands";
import {
  assertSupportedPermissionProfile,
  createExecutionReviewModule,
} from "./approval.js";
import { buildToolReviewContext } from "./review-context.js";
import { createPermissionProfileControl, noSandboxBackendReason, type HostPermissionProfileControl } from "./session-permissions.js";
import { createHostBashRunner, createSandboxedHelperLauncher, unavailableHelperLauncher } from "./bash-runner.js";
import { createEgressProxyManager, type EgressProxyManagerOptions } from "./egress-proxy/index.js";
import { HostClassifier, type DecisionsFetch } from "./classifier/host-classifier.js";
import { ProcessLeaseRecords, processLeaseDirectory } from "./process-leases.js";
import { resolveClassifierApiKey } from "./classifier/credentials.js";
import { PermissionCoordinator, runReclaimSteps, type DenialCorrectionStore } from "./permission-coordinator.js";
import { createPlanIdentityResolver, resolveSessionDelegation } from "./plan-identity.js";
import { chiliStatePaths, compileMcpSandboxPolicy } from "./sandbox-policy.js";
import { chiliHomeProtectedObjects } from "@chili/tools";
import { loadHostConfig, type HostAgentConfig } from "./config.js";
import { resolveAgentAncestry } from "./agent-expansion.js";
import { createIdFactory } from "./id.js";
import type { HostModelName, HostReasoningLevel } from "./model.js";
import { createHostModel, resolveHostRuntimeModelSelection } from "./model.js";
import {
  createHostMcpRuntime,
  type HostMcpRuntime,
  type HostMcpRuntimeOptions,
} from "./mcp-control.js";
import { readUserModelSelection, writeUserModelSelection } from "./user-model-state.js";
import { HostModuleRegistry, type HostModule, type HostHookDiagnostic } from "./hooks.js";
import { createModuleExecutionGate } from "./module-gate.js";

const DEV_MAX_TURNS = 128;
const DEV_MAX_REPEATED_TOOL_CALLS = 20;
const DEV_MAX_TOOL_CALLS_PER_TURN = 200;
const DEV_MAX_CONCURRENT_TOOL_CALLS = 32;
const STALE_TURN_RECOVERY_MS = 30 * 60 * 1000;
const STALE_TURN_RECOVERY_INTERVAL_MS = 30_000;
const DEFAULT_READ_MAX_BYTES = 32 * 1024;
const READ_MAX_BYTES_LIMIT = 256 * 1024;

async function canonicalSkillWorkspace(cwd: string): Promise<string> {
  const absolute = resolve(cwd);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (
      error instanceof Error
      && "code" in error
      && ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR")
    ) {
      return absolute;
    }
    throw error;
  }
}

export interface ChiliHostOptions {
  cwd: string;
  provider?: string;
  model?: HostModelName;
  reasoningLevel?: HostReasoningLevel;
  serviceTier?: ServiceTier;
  permissionProfile?: RuntimePermissionProfileId;
  onEvent?: (event: ChiliEvent) => void;
  modules?: readonly HostModule[];
  onHookError?: (diagnostic: HostHookDiagnostic) => void;
  userInputQueue?: DeferredUserInputQueue;
  /** Human approval broker for the request-approval mode; created when omitted. */
  approvalQueue?: DeferredApprovalQueue;
  chiliHome?: string;
  projectRoot?: string;
  deferMcpConnect?: boolean;
  mcpSandbox?: HostMcpRuntimeOptions["sandbox"];
  resolveMcpSession?: HostMcpRuntimeOptions["resolveSession"];
  mcpConnectMode?: "eager" | "background" | "manual";
  /** Test seam: replaces the process launch after Host permits and policy compilation. */
  bashRunner?: BashRunner;
  /** Restricted-mode shell backend. Defaults to the platform backend; `null` disables it. */
  sandboxBackend?: SandboxBackend | null;
  /**
   * Loopback ports Chili itself listens on (runtime HTTP server, managed egress
   * proxies); loopback increments to them are never authorizable.
   */
  hostOwnedPorts?: () => Iterable<number>;
  /** How long a tightening waits for process trees beyond the new boundary (default 15 s; tests shorten it). */
  permissionReclaimTimeoutMs?: number;
  /** Managed egress proxy options (tests inject a resolver/connector/address policy). */
  egressProxy?: EgressProxyManagerOptions;
  modelRouter?: ModelRouter;
  reviewerModelRouter?: ModelRouter;
  classifierFetch?: DecisionsFetch;
  reviewTimeoutMs?: number;
  staleTurnRecoveryMs?: number;
  staleTurnRecoveryIntervalMs?: number | false;
  sessionClaimLeaseMs?: number;
  sessionClaimHeartbeatMs?: number;
  onStaleTurnRecoveryError?: (error: unknown) => void;
  mcpRuntimeFactory?: (
    options: HostMcpRuntimeOptions,
    baseCommands: PromptCommandControl,
  ) => Promise<HostMcpRuntime>;
}

export interface ChiliHost {
  cwd: string;
  identity: ExecutionIdentity;
  store: SqliteEventStore;
  events: ObservableEventStore;
  /** Pending human approvals; clients attach to decide for a root conversation (design §6.1). */
  approvals: DeferredApprovalQueue;
  runtime: SingleAgentRuntime;
  service: RuntimeService;
  agents: AgentControlService;
  permissions: HostPermissionProfileControl;
  commands: PromptCommandControl;
  mcp: import("@chili/protocol").RuntimeMcpControlService;
  recovery: SnapshotRecoveryService;
  defaultModelSelection?: ModelSelection;
  defaultReasoningLevel?: HostReasoningLevel;
  defaultServiceTier?: ServiceTier;
  /**
   * Approve once an action the automatic reviewer explicitly denied (design §6.2).
   * Puts a trusted note in the caller's context and records a one-time
   * fingerprint; it never runs the tool. Only an identical later call skips
   * the model review, once.
   */
  correctDeniedCall(input: { rootSessionId: SessionId; callId: string; idempotencyKey?: string }): Promise<DeniedCallCorrectionOutcome>;
  /** Model denials of a root conversation that can still be corrected, oldest first (Host memory only). */
  correctableDenials(rootSessionId: SessionId): Array<{ callId: string; actorSessionId: SessionId; toolName: string; summary: string }>;
  waitForAgents(): Promise<void>;
  close(): Promise<void>;
}

export type DeniedCallCorrectionOutcome =
  | RuntimeDeniedCallCorrectionResult
  | { status: "not_found" | "used" | "unavailable"; callId: string; message: string };

export type { HostPermissionProfileControl } from "./session-permissions.js";

export async function createChiliHost(options: ChiliHostOptions): Promise<ChiliHost> {
  assertSupportedPermissionProfile(options.permissionProfile ?? "auto-review");
  let hooks: HostModuleRegistry | undefined;
  const identity = await resolveHostExecutionIdentity(options);
  const cwd = identity.workspaceRoot;
  const stateDir = join(cwd, ".chili");
  await mkdir(stateDir, { recursive: true });

  const createId = createIdFactory();
  const chiliHome = identity.profilePath;
  const executionIdentityForCwd = async (requestedCwd: string): Promise<ExecutionIdentity> => {
    const canonicalCwd = await canonicalSkillWorkspace(requestedCwd);
    const relation = relative(identity.projectRoot, canonicalCwd);
    const withinHostProject = relation === "" || (!isAbsolute(relation) && relation !== ".." && !relation.startsWith("../"));
    return resolveHostExecutionIdentity({
      cwd: canonicalCwd, chiliHome,
      ...(withinHostProject ? { projectRoot: identity.projectRoot } : {}),
      ...(identity.authPath ? { authPath: identity.authPath } : {}),
    });
  };
  const memoryOptionsForCwd = async (requestedCwd: string) => {
    const current = await executionIdentityForCwd(requestedCwd);
    return { chiliHome, projectRoot: current.projectRoot, projectId: current.projectId };
  };
  const baseCommands = createFilesystemPromptCommandControl({ cwd, chiliHome });
  let commands: PromptCommandControl = baseCommands;
  let sqliteStore: SqliteEventStore;
  // Sessions recorded before this Host existed mean the user lived with per-call review.
  const priorInstall = existsSync(join(stateDir, "chili.sqlite"));
  const owner = new HostOwnerClaim(join(stateDir, "chili.sqlite"));
  let unsubscribeGuardians: (() => void) | undefined;
  try {
    sqliteStore = new SqliteEventStore(join(stateDir, "chili.sqlite"), { hostOwnerToken: owner.token });
    unsubscribeGuardians = observeProcessGuardianLifecycle((event) => {
      if (event.ownerId !== owner.token) return;
      if (event.type === "started") owner.registerGuardian(event.pid);
      else owner.unregisterGuardian(event.pid);
    });
  } catch (error) {
    hooks?.close();
    owner.release();
    throw error;
  }
  let processes: ManagedProcessManager;
  const eventStore = new ObservableEventStore(sqliteStore, { sessionProcesses: (sessionId) => processes.sessionProcesses(sessionId) });
  const approvals = options.approvalQueue ?? new DeferredApprovalQueue({
    events: { publish: (event: RuntimeEvent) => eventStore.append(event) },
    createId,
  });
  const unsubscribeObserver = eventStore.subscribe((event) => {
    if (hooks?.observesRuntime) hooks.observeRuntime(compactRuntimeEvent(event));
    // An archived conversation or agent can no longer decide or run its calls.
    if (event.type === "session.archived") void approvals.closeSession(event.payload.sessionId, "session_closed");
  });
  const initializationDrains: Array<() => unknown> = [];
  const pendingModelSelectionWrites = new Set<Promise<void>>();
  let cleanupMcp: (() => unknown) | undefined;
  try {
    const staleTurnRecoveryMs = nonNegativeDuration(
      options.staleTurnRecoveryMs,
      STALE_TURN_RECOVERY_MS,
      "staleTurnRecoveryMs",
    );
    const staleTurnRecoveryIntervalMs = options.staleTurnRecoveryIntervalMs === false
      ? false
      : positiveDuration(
          options.staleTurnRecoveryIntervalMs,
          STALE_TURN_RECOVERY_INTERVAL_MS,
          "staleTurnRecoveryIntervalMs",
        );
    let staleTurnRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let staleTurnRecoveryRun: Promise<void> | undefined;
    let hostClosing = false;
    initializationDrains.push(() => {
      hostClosing = true;
      if (staleTurnRecoveryTimer) clearTimeout(staleTurnRecoveryTimer);
      return staleTurnRecoveryRun?.catch(() => undefined);
    });
    initializationDrains.push(() => options.userInputQueue?.denyAll("Host initialization failed."));
    initializationDrains.push(() => approvals.closeAll("host_closed"));
    let recoveryIdle = false;
    const reconcileStaleRuntimeState = async (includePending = false): Promise<void> => {
      const now = Date.now();
      await eventStore.reconcileStaleTurns({
        incremental: !includePending,
        staleBefore: now - staleTurnRecoveryMs,
        now,
        createId,
        status: "failed",
        reason: "stale_turn_recovered",
      });
      const candidates = sqliteStore.inputRecoveryCandidates(includePending);
      await service.recoverInputs({ includePending, candidates: candidates.root });
      await childService.recoverInputs({ includePending, candidates: candidates.child });
      recoveryIdle = !candidates.root.length && !candidates.child.length && !sqliteStore.hasRecoveryWork();
    };
    const scheduleStaleTurnRecovery = (): void => {
      if (hostClosing || staleTurnRecoveryIntervalMs === false) return;
      staleTurnRecoveryTimer = setTimeout(() => {
        staleTurnRecoveryTimer = undefined;
        if (hostClosing) return;
        const run = reconcileStaleRuntimeState();
        staleTurnRecoveryRun = run;
        void run.catch((error: unknown) => {
          if (!hostClosing) {
            try {
              options.onStaleTurnRecoveryError?.(error);
            } catch {
              // Recovery diagnostics must not turn a retryable maintenance error
              // into an unhandled rejection that crashes the host process.
            }
          }
        }).finally(() => {
          if (staleTurnRecoveryRun === run) staleTurnRecoveryRun = undefined;
          scheduleStaleTurnRecovery();
        }).catch(() => undefined);
      }, recoveryIdle ? Math.max(staleTurnRecoveryIntervalMs, Math.min(60_000, staleTurnRecoveryIntervalMs * 12)) : staleTurnRecoveryIntervalMs);
      (staleTurnRecoveryTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    };
    const config = await loadHostConfig(cwd, { chiliHome });
    const childToolPolicyResolver = createSessionToolPolicyResolver(eventStore);
    let delegationPolicyGate: DelegationPolicyGate | undefined;
    const delegationToolPolicyResolver = createDelegationToolPolicyResolver(() => delegationPolicyGate);
    const rootToolPolicyResolver = combineToolAccessPolicyResolvers(
      createAgentExpansionToolPolicyResolver(eventStore, config.agents),
      delegationToolPolicyResolver,
    );
    const combinedChildToolPolicyResolver = combineToolAccessPolicyResolvers(
      childToolPolicyResolver,
      rootToolPolicyResolver,
    );
    const hostModelInput: { provider?: string; model?: HostModelName; reasoningLevel?: HostReasoningLevel; serviceTier?: ServiceTier } = {};
    if (options.provider !== undefined) hostModelInput.provider = options.provider;
    if (options.model !== undefined) hostModelInput.model = options.model;
    if (options.reasoningLevel !== undefined) hostModelInput.reasoningLevel = options.reasoningLevel;
    if (options.serviceTier !== undefined) hostModelInput.serviceTier = options.serviceTier;
    const explicitModelSelection = options.provider !== undefined || options.model !== undefined;
    const persistedUserModelSelection = explicitModelSelection ? undefined : await readPersistedUserModelSelection(chiliHome);
    const modelInput = { ...hostModelInput };
    if (!explicitModelSelection && persistedUserModelSelection) {
      modelInput.provider = persistedUserModelSelection.provider;
      modelInput.model = persistedUserModelSelection.model;
    }
    const providers = new ProviderSettings(new FileAuthStorage(identity.authPath ?? defaultAuthPath(chiliHome)), customProviderConfigPath(chiliHome));
    const providerModel = options.modelRouter ?? await createHostModel(modelInput, {
      authStorage: providers.authStorage, configPath: providers.configPath, profileId: identity.profileId,
    });
    const runtimeModelSelection = explicitModelSelection ? resolveHostRuntimeModelSelection(hostModelInput, providers.configPath) : undefined;
    const serviceDefaultModelSelection = runtimeModelSelection ?? persistedUserModelSelection;
    const skillRegistryForCwd = async (requestedCwd: string): Promise<SkillRegistry> => {
      const canonicalCwd = await canonicalSkillWorkspace(requestedCwd);
      const current = await executionIdentityForCwd(canonicalCwd);
      return discoverSkills({ cwd: canonicalCwd, chiliHome, projectRoot: current.projectRoot });
    };
    await skillRegistryForCwd(cwd);
    let mcpRuntime: HostMcpRuntime | undefined;
    // Assigned once the sandbox backend exists below; probes before that report nothing.
    let permissionBackendStatus: (() => Promise<RuntimeSandboxBackendStatus>) | undefined;
    // Assigned once the egress manager exists below.
    let hostPortsForWarnings: (() => Iterable<number>) | undefined;
    const permissions = await createPermissionProfileControl(chiliHome, sqliteStore, eventStore, options.permissionProfile, {
      priorInstall,
      backendStatus: () => permissionBackendStatus ? permissionBackendStatus() : Promise.reject(new Error("Sandbox backend is not ready")),
      hostOwnedPorts: () => hostPortsForWarnings?.() ?? [],
      // Pools are partitioned by session authority; a mode change must not reuse old stdio servers.
      // Every reclaim step runs even when another fails (MCP servers, foreground and background Bash, proxy
      // leases and forwarding); any failure reports the tightening as incomplete, and a retry continues it.
      onChanged: (change) => runReclaimSteps([
        () => mcpRuntime?.invalidateSessionConnections(),
        // Tightening: block old permits, then end process trees beyond the new boundary before reporting.
        ...(change ? [() => permissionCoordinator.permissionModeChanged(change)] : []),
      ]),
    });
    const modelHooks: ModelLifecycleHooks = {
      ...(options.modules?.some((module) => module.model?.started) ? {
        started: (context) => hooks!.modelLifecycle.started?.(context),
      } : {}),
      ...(options.modules?.some((module) => module.model?.event) ? {
        event: (context, event) => hooks!.modelLifecycle.event?.(context, event),
      } : {}),
      ...(options.modules?.some((module) => module.model?.ended) ? {
        ended: (outcome) => hooks!.modelLifecycle.ended?.(outcome),
      } : {}),
    };
    const modelScope: ModelLifecycleOptions = {
      onError: (diagnostic) => hooks!.diagnose({ moduleId: "chili.model-lifecycle", point: `model.${diagnostic.point}`,
        error: diagnostic.error instanceof Error ? diagnostic.error : new Error(String(diagnostic.error)) }),
      resolveContext: async (input) => {
        const session = await eventStore.session(input.sessionId);
        if (!session) throw new Error(`Missing model request session: ${input.sessionId}`);
        return { agentRole: session.agent ? "child" : "root",
          ...(session.agent ? { parentSessionId: session.agent.parentSessionId } : {}) };
      },
    };
    const model = withModelLifecycle(providerModel, modelHooks, modelScope);
    const reviewerModel = options.reviewerModelRouter
      ? withModelLifecycle(options.reviewerModelRouter, modelHooks, modelScope) : model;
    // Restricted modes launch Bash only through a probed OS sandbox (design §8);
    // other platforms stay unavailable until their backend passes acceptance.
    // One managed egress proxy per Host; a lease per approved internet/LAN launch (design §5.1).
    const egress = createEgressProxyManager({
      ...options.egressProxy,
      // Never place a proxy on a port a command may already reach directly, nor on one another Chili
      // process still holds for a tree that has not ended (round 6 §3).
      avoidPorts: () => [...(options.egressProxy?.avoidPorts?.() ?? []), ...permissionCoordinator.activeLoopbackPorts(),
        ...foreignHostOwnedPorts({ chiliHome })],
      // Every Chili process refuses loopback grants to this lease's port, not only this Host.
      registerPort: (port) => reserveHostOwnedPort(port, { chiliHome, purpose: "egress-proxy" }),
    });
    /** Every port Chili listens on, across processes sharing this CHILI_HOME (and the default one). */
    const allHostOwnedPorts = (): number[] => [...new Set([...registeredHostOwnedPorts({ chiliHome }), ...registeredHostOwnedPorts(),
      ...(options.hostOwnedPorts?.() ?? []), ...egress.reservedPorts()])];
    hostPortsForWarnings = allHostOwnedPorts;
    initializationDrains.push(() => egress.close());
    const sandboxBackend = options.sandboxBackend === null ? undefined
      : options.sandboxBackend ?? (process.platform === "darwin" ? createMacOsSeatbeltBackend()
        // Probe-gated: an unavailable helper, kernel or AppArmor policy disables restricted Bash.
        // The workspace is never a trusted helper location, not even for the first probe.
        : process.platform === "linux" ? createLinuxBwrapBackend({ workspaceRoot: cwd }) : undefined);
    const classifier = new HostClassifier(sqliteStore, eventStore,
      resolveClassifierApiKey({ env: process.env, chiliHome }), options.classifierFetch);
    // Clients show why restricted Bash is off. Probe with the workspace write root that launches use,
    // so a backend that would refuse it (helper inside the workspace, hard-link limits) says so here.
    // Reads refresh this on every turn; the workspace check runs at most every 30 s.
    const statusWriteRoots = [{ path: cwd, kind: "tree" as const, origin: "workspace" as const }];
    let scopedStatus: { at: number; status: Promise<RuntimeSandboxBackendStatus> } | undefined;
    permissionBackendStatus = async () => {
      if (!sandboxBackend) return { backend: "none", available: false, disabledReason: noSandboxBackendReason() };
      if (!scopedStatus || Date.now() - scopedStatus.at >= 30_000) {
        const entry = { at: Date.now(), status: sandboxBackend.probe({ writeRoots: statusWriteRoots, workspaceRoot: cwd }).then((capabilities) => ({
          backend: capabilities.backend, available: capabilities.available,
          ...(capabilities.disabledReason ? { disabledReason: capabilities.disabledReason } : {}) })) };
        scopedStatus = entry;
        entry.status.catch(() => { if (scopedStatus === entry) scopedStatus = undefined; });
      }
      return scopedStatus.status;
    };
    void permissions.refreshBackendStatus();
    // Durable corrections: committed with their events in one store transaction, then announced to subscribers.
    const corrections: DenialCorrectionStore = {
      recordModelDenial: (input) => sqliteStore.recordModelDenial(input),
      correctableDenials: (rootSessionId) => sqliteStore.correctableDenials(rootSessionId),
      beginDenialCorrection: (input) => {
        const result = sqliteStore.beginDenialCorrection({ ...input, approvalId: input.approvalId as ApprovalId, time: Date.now() });
        eventStore.announceCommitted(result.events);
        return result;
      },
      attachCorrectionNote: (input) => sqliteStore.attachCorrectionNote({ ...input, approvalId: input.approvalId as ApprovalId }),
      withdrawDenialCorrection: (input) => {
        eventStore.announceCommitted(sqliteStore.withdrawDenialCorrection({ ...input, approvalId: input.approvalId as ApprovalId, time: Date.now() }));
      },
      consumeDenialCorrection: (input) => {
        const result = sqliteStore.consumeDenialCorrection({ ...input, time: Date.now() });
        if (result) eventStore.announceCommitted(result.events);
        return result;
      },
    };
    const permissionCoordinator = new PermissionCoordinator({
      // The real human broker: cards reach attached clients; without one the call is refused.
      broker: approvals,
      corrections,
      // Shared by every Host on this store, so a correction survives restarts and other Hosts can match it.
      correctionKeys: new ActionKeyer(sqliteStore.hostSecret("denial-correction")),
      mcp: () => mcpRuntime,
      capabilities: async (probe) => sandboxBackend ? await sandboxBackend.probe(probe) : undefined,
      // Every proxy port is Chili's own: a loopback grant must never borrow a lease.
      hostOwnedPorts: allHostOwnedPorts,
      chiliHome,
      egressAvailable: () => true,
      createId,
      ...(options.permissionReclaimTimeoutMs ? { reclaimTimeoutMs: options.permissionReclaimTimeoutMs } : {}),
      onDenyWithFeedback: ({ rootSessionId, feedback }) => {
        // Persisted as the root session's next input once the interrupted turn settles.
        service.submitPromptAsync({ sessionId: rootSessionId, text: feedback, mode: "queue", inputSource: "approval:feedback" });
      },
    });
    const permissionBinding = async (sessionId: SessionId) => {
      const settings = await permissions.settings(sessionId);
      return { profile: settings.profile, revision: settings.revision,
        ...(settings.globalRevision === undefined ? {} : { globalRevision: settings.globalRevision }) };
    };
    const resolvePlanIdentity = createPlanIdentityResolver(eventStore, {
      nextCallSeq: root => classifier.nextCallSeq(root),
      inheritedRootTurn: (sessionId, submissionId) => permissionCoordinator.inheritedRootTurn(sessionId, submissionId),
    });
    // Restricted plans start fixed rg/Git helpers only through the backend; without one they are refused.
    const helperLauncher = (grant: ExecutionGrant) => sandboxBackend
      ? createSandboxedHelperLauncher({ backend: sandboxBackend, grant, hostState: () => chiliStatePaths(chiliHome), chiliHome })
      : unavailableHelperLauncher;
    const reviewModule = createExecutionReviewModule({
      classifier,
      coordinator: permissionCoordinator,
      settings: permissions.settings,
      promptSettings: permissions.promptSettings,
      model: reviewerModel,
      contextForRequest: (request) => buildToolReviewContext(eventStore, request),
      modelSelectionForRequest: async (request) => {
        const events = await eventStore.events({ sessionId: request.sessionId, type: "session.model_changed", tail: true, limit: 1 });
        const latest = events[0];
        return latest?.type === "session.model_changed"
          ? restoreOpenAIModelSelection((latest as Extract<RuntimeEvent, { type: "session.model_changed" }>).payload.modelSelection)
          : serviceDefaultModelSelection;
      },
      assertRequestCurrent: async (request) => { await resolveAgentAncestry(eventStore, request.sessionId); },
      ...(options.reviewTimeoutMs === undefined ? {} : { timeoutMs: options.reviewTimeoutMs }),
    });
    // Private temp directories live directly under the system temp root; only those may be reclaimed.
    const processLeases = new ProcessLeaseRecords(processLeaseDirectory(chiliHome), { tempRoots: [await realpath(tmpdir())] });
    // Before any launch: release what leases of a crashed Host left behind (design §5.2).
    await processLeases.reclaimOrphans();
    // Ports a previous Host held for trees that had not ended: released once those groups are gone.
    try { releaseHostPortHolds({ chiliHome }); } catch { /* Readers keep live holds anyway. */ }
    const bashRunner = createHostBashRunner({
      permits: permissionCoordinator.permits,
      quarantineDirectory: join(chiliHome, "run", "quarantine"),
      leases: processLeases,
      hostOwnedPorts: allHostOwnedPorts,
      hostState: () => chiliStatePaths(chiliHome),
      chiliHome,
      ...(sandboxBackend ? { backend: sandboxBackend } : {}),
      settings: (sessionId) => permissions.settings(sessionId),
      launches: permissionCoordinator,
      egress,
      ...(options.bashRunner ? { launcher: options.bashRunner } : {}),
    });
    processes = new ManagedProcessManager({
      onEvent: (event) => eventStore.publishProcessEvent(event),
      onNotice: async (sessionId, processId, text, toolPolicy) => {
        const session = await eventStore.session(sessionId);
        if (hostClosing || session?.status !== "active") return;
        const source = processNoticeSource(processId);
        (session.agent ? childService : service).submitPromptAsync({ sessionId, text, mode: "followup",
          submissionId: source, inputSource: source, ...(toolPolicy ? { toolPolicy } : {}) });
      },
      onObserved: async (sessionId, processId) => {
        const session = await eventStore.session(sessionId);
        if (hostClosing || session?.status !== "active") return;
        const runtime = session.agent ? childService : service;
        runtime.withdrawPendingNotice(sessionId, processNoticeSource(processId));
      },
      onNoticeError: (error) => hooks!.diagnose({ moduleId: "chili.session-resources", point: "process.notice",
        error: error instanceof Error ? error : new Error(String(error)) }),
    });
    initializationDrains.push(() => processes.close("runtime_closed"));
    const childRunLimiter = new LocalSubagentConcurrencyLimiter(config.agents.maxConcurrent);
    const builtinTools = new BuiltinToolCatalog();
    const registry = createToolRegistry(builtinTools, skillRegistryForCwd, bashRunner, processes, childRunLimiter);
    const childRegistry = createToolRegistry(builtinTools, skillRegistryForCwd, bashRunner, processes, childRunLimiter);
    if (options.userInputQueue) {
      const userInputTool = createRequestUserInputTool(
        options.userInputQueue,
        { publish: (event: RuntimeEvent) => eventStore.append(event) },
        createId,
      );
      builtinTools.register(registry, userInputTool);
      builtinTools.register(childRegistry, userInputTool);
    }
    cleanupMcp = () => mcpRuntime?.close();
    hooks = new HostModuleRegistry({
      builtins: [{
        id: "chili.prompt.context",
        prompt: { collect: async (context) => {
          const input = {
            cwd: context.cwd,
            ...(await memoryOptionsForCwd(context.cwd)),
            skillRegistry: await skillRegistryForCwd(context.cwd),
            ...(context.turn ? { turn: context.turn } : {}),
          };
          return context.agentKind === "child"
            ? buildHostChildPromptFragments({ ...input, sessionId: context.sessionId, store: eventStore })
            : buildHostPromptFragments(input);
        } },
      }, {
        id: "chili.agent-expansion",
        prompt: { collect: () => [agentExpansionPromptFragment(config.agents)] },
      }, reviewModule, {
        id: "chili.model-selection",
        modelSelection: { changed: async (input) => {
          if (input.sessionOnly) return;
          const write = writeUserModelSelection(input.modelSelection, { chiliHome });
          pendingModelSelectionWrites.add(write);
          try { await write; } finally { pendingModelSelectionWrites.delete(write); }
        } },
      }],
      modules: [
        ...(options.modules ?? []),
        ...(options.onEvent ? [{ id: "host.legacy-on-event", runtime: { event: (event: RuntimeEvent) => options.onEvent!(event) } }] : []),
      ],
      ...(options.onHookError ? { onError: options.onHookError } : {}),
    });
    const executionGate = createModuleExecutionGate({ classifier, modules: hooks, settings: permissions.settings, coordinator: permissionCoordinator,
      assertRequestCurrent: async (request) => { await resolveAgentAncestry(eventStore, request.sessionId); } });
    const promptFragments: RuntimePromptFragmentsProvider = ({ signal, ...context }) =>
      hooks!.collectPrompt({ ...context, agentKind: "root" }, signal);
    const childPromptFragments: RuntimePromptFragmentsProvider = ({ signal, ...context }) =>
      hooks!.collectPrompt({ ...context, agentKind: "child" }, signal);
    const snapshotProvider = new FileSystemSnapshotProvider({
      rootDir: join(stateDir, "snapshots"),
      createId,
    });
    const childToolExecutor = new ToolExecutor({
      builtinTools,
      registry: childRegistry,
      executionContext: (operation) => withProcessOwner(owner.token, operation),
      events: { publish: (event: RuntimeEvent) => eventStore.append(event) },
      gate: executionGate,
      permits: permissionCoordinator.permits,
      resolvePlanIdentity,
      permissionBinding,
      helperLauncher,
      // Direct file tools enforce the same CHILI_HOME list as the OS sandbox.
      protectedState: (scope) => chiliHomeProtectedObjects(chiliHome, scope),
      lifecycle: hooks.toolLifecycle,
      policyResolver: combinedChildToolPolicyResolver,
      snapshotProvider,
      createId,
      maxResultOutputBytes: 128_000,
    });
    const childContextBudget = {
      fallbackInputChars: 500_000,
      maxToolResultChars: 80_000,
      preserveRecentMessages: 12,
    };
    const childRuntime = new SingleAgentRuntime({
      store: eventStore,
      model,
      toolRegistry: childRegistry,
      toolExecutor: childToolExecutor,
      toolExposure: createHostToolExposure(eventStore),
      toolPolicyResolver: combinedChildToolPolicyResolver,
      createId,
      contextBudget: childContextBudget,
      retryPolicy: {
        maxAttempts: 2,
        initialDelayMs: 500,
      },
      doomLoopGuard: {
        maxRepeatedToolCalls: DEV_MAX_REPEATED_TOOL_CALLS,
        maxToolCallsPerTurn: DEV_MAX_TOOL_CALLS_PER_TURN,
      },
      maxConcurrentToolCalls: DEV_MAX_CONCURRENT_TOOL_CALLS,
    });
    const onSessionDeleteCleanupError = (error: unknown, sessionId: SessionId): void => {
      hooks!.diagnose({ moduleId: "chili.session-resources", point: "runtime.sessionDeleted",
        error: new Error(`Resource cleanup failed for deleted session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`),
      });
    };
    const stopRuntimeProcesses = async (child: boolean): Promise<void> => {
      if (hostClosing) return; // Host close already drains the shared manager.
      const running = new Set(processes.sessionProcesses().filter((item) => item.status === "running").map((item) => item.sessionId));
      if (running.size === 0) return;
      const sessions = (await eventStore.sessions()).filter((row) => running.has(row.id) && Boolean(row.agent) === child);
      await Promise.all(sessions.map((row) => processes.stopSession(row.id, "runtime_closed")));
    };
    const childService = new RuntimeService({
      runtime: childRuntime,
      executionContext: (operation) => withProcessOwner(owner.token, operation),
      executionIdentityResolver: executionIdentityForCwd,
      store: eventStore,
      cwd,
      createId,
      maxTurns: DEV_MAX_TURNS,
      contextBudget: childContextBudget,
      promptFragments: childPromptFragments,
      ...(serviceDefaultModelSelection ? { defaultModelSelection: serviceDefaultModelSelection } : {}),
      ...(options.reasoningLevel !== undefined ? { defaultReasoningLevel: options.reasoningLevel } : {}),
      ...(options.serviceTier !== undefined ? { defaultServiceTier: options.serviceTier } : {}),
      onModelChanged: (input) => hooks!.modelChanged(input),
      agentLifecycle: hooks.agentLifecycle,
      sessionAccess: "child",
      stopRuntimeResources: () => stopRuntimeProcesses(true),
      stopManagedProcess: (sessionId, processId) => processes.stopProcess(sessionId, processId),
      stopSessionResources: async (sessionId, reason) => {
        const [stopped] = await Promise.all([processes.stopSession(sessionId, reason), mcpRuntime?.releaseSession(sessionId, reason === "session_archived" || reason === "session_deleted")]);
        return stopped;
      },
      onSessionDeleteCleanupError,
      runInput: async (sessionId, signal, run) => {
        const permit = await childRunLimiter.acquireRun(sessionId, signal);
        try { return await permit.run(run); } finally { permit.release(); }
      },
      ...(options.sessionClaimLeaseMs !== undefined ? { sessionClaimLeaseMs: options.sessionClaimLeaseMs } : {}),
      ...(options.sessionClaimHeartbeatMs !== undefined ? { sessionClaimHeartbeatMs: options.sessionClaimHeartbeatMs } : {}),
    });
    initializationDrains.push(() => childService.shutdown("runtime_closed"));
    const toolExecutor = new ToolExecutor({
      builtinTools,
      registry,
      executionContext: (operation) => withProcessOwner(owner.token, operation),
      events: { publish: (event: RuntimeEvent) => eventStore.append(event) },
      gate: executionGate,
      permits: permissionCoordinator.permits,
      resolvePlanIdentity,
      permissionBinding,
      helperLauncher,
      // Direct file tools enforce the same CHILI_HOME list as the OS sandbox.
      protectedState: (scope) => chiliHomeProtectedObjects(chiliHome, scope),
      lifecycle: hooks.toolLifecycle,
      policyResolver: rootToolPolicyResolver,
      snapshotProvider,
      createId,
      maxResultOutputBytes: 256_000,
    });
    const runtimeContextBudget = {
      fallbackInputChars: 500_000,
      maxToolResultChars: 80_000,
      preserveRecentMessages: 12,
    };
    const runtime = new SingleAgentRuntime({
      permissionDefaults: permissions.newSnapshot,
      store: eventStore,
      model,
      toolRegistry: registry,
      toolExecutor,
      toolExposure: createHostToolExposure(eventStore, {
        defaultModel: options.modelRouter ? serviceDefaultModelSelection : resolveHostRuntimeModelSelection(modelInput, providers.configPath),
        modelRouter: providerModel,
        delegationEnabled: async (sessionId): Promise<boolean> => (await service.getDelegationConfig(sessionId)).policy !== "off",
      }),
      toolPolicyResolver: rootToolPolicyResolver,
      createId,
      contextBudget: runtimeContextBudget,
      retryPolicy: {
        maxAttempts: 2,
        initialDelayMs: 500,
      },
      doomLoopGuard: {
        maxRepeatedToolCalls: DEV_MAX_REPEATED_TOOL_CALLS,
        maxToolCallsPerTurn: DEV_MAX_TOOL_CALLS_PER_TURN,
      },
      maxConcurrentToolCalls: DEV_MAX_CONCURRENT_TOOL_CALLS,
    });
    const service = new RuntimeService({
      ensureSessionPermissions: permissions.getSession,
      providers,
      runtime,
      executionContext: (operation) => withProcessOwner(owner.token, operation),
      executionIdentityResolver: executionIdentityForCwd,
      store: eventStore,
      cwd,
      createId,
      maxTurns: DEV_MAX_TURNS,
      contextBudget: runtimeContextBudget,
      promptFragments,
      ...(serviceDefaultModelSelection ? { defaultModelSelection: serviceDefaultModelSelection } : {}),
      ...(options.reasoningLevel !== undefined ? { defaultReasoningLevel: options.reasoningLevel } : {}),
      ...(options.serviceTier !== undefined ? { defaultServiceTier: options.serviceTier } : {}),
      onModelChanged: (input) => hooks!.modelChanged(input),
      agentLifecycle: hooks.agentLifecycle,
      stopRuntimeResources: () => stopRuntimeProcesses(false),
      stopManagedProcess: (sessionId, processId) => processes.stopProcess(sessionId, processId),
      stopSessionResources: async (sessionId, reason) => {
        const ending = reason === "session_archived" || reason === "session_deleted";
        // Session approvals and unused permits end with their root conversation (design §1 lifecycle).
        if (ending) { permissionCoordinator.forgetSession(sessionId); classifier.forgetSession(sessionId); }
        const [stopped] = await Promise.all([processes.stopSession(sessionId, reason), mcpRuntime?.releaseSession(sessionId, ending)]);
        return stopped;
      },
      onSessionDeleteCleanupError,
      ...(!options.modelRouter && process.env.CHILI_DISABLE_AUTO_TITLE !== "1" ? {
        generateSessionTitle: (input: { sessionId: SessionId; prompt: string; modelSelection?: ModelSelection; signal: AbortSignal }) =>
          generateSessionTitle({ model: providerModel, ...input }),
      } : {}),
      ...(options.sessionClaimLeaseMs !== undefined ? { sessionClaimLeaseMs: options.sessionClaimLeaseMs } : {}),
      ...(options.sessionClaimHeartbeatMs !== undefined ? { sessionClaimHeartbeatMs: options.sessionClaimHeartbeatMs } : {}),
    });
    const recovery = new SnapshotRecoveryService({ store: eventStore, snapshotProvider, createId, sessionOperations: service });
    initializationDrains.push(() => service.shutdown("runtime_closed"));
    delegationPolicyGate = new DelegationPolicyGate({
      store: eventStore,
      getDelegationConfig: (sessionId) => service.getDelegationConfig(sessionId),
    });
    const delegationController = createDelegationToolController(service);
    builtinTools.register(registry, createDelegationStatusTool(delegationController));
    builtinTools.register(registry, createDelegationSetTool(delegationController));
    const agents = new AgentControlService({
      normalizePolicy: (policy) => ({
        ...policy,
        ...(policy.allowedTools ? {
          allowedTools: filterToolsByPolicy(registry.list(), { allowedTools: policy.allowedTools }).map((tool) => tool.name),
        } : {}),
        ...(policy.deniedTools ? {
          deniedTools: [...new Set([
            ...policy.deniedTools,
            ...registry.list().filter((tool) => !isToolVisible(tool, { deniedTools: policy.deniedTools! })).map((tool) => tool.name),
          ])],
        } : {}),
      }),
      store: eventStore,
      runtime: childService,
      rootRuntime: service,
      maxChildren: config.agents.maxChildren,
      maxDepth: config.agents.maxDepth,
      createId,
    });
    await reconcileStaleRuntimeState(true);
    for (const agentRegistry of [registry, childRegistry]) {
      builtinTools.register(agentRegistry, createAgentSpawnTool(agents));
      builtinTools.register(agentRegistry, createAgentListTool(agents));
      builtinTools.register(agentRegistry, createAgentSendTool(agents));
      builtinTools.register(agentRegistry, suspendAgentTool(createAgentWaitTool(agents), childRunLimiter));
      builtinTools.register(agentRegistry, createAgentStopTool(agents));
      builtinTools.register(agentRegistry, createAgentResumeTool(agents));
    }
    mcpRuntime = await (options.mcpRuntimeFactory ?? createHostMcpRuntime)({
      cwd,
      chiliHome,
      registries: [registry, childRegistry],
      ...(options.userInputQueue ? { userInputQueue: options.userInputQueue } : {}),
      ...(options.mcpSandbox ? { sandbox: options.mcpSandbox }
        : sandboxBackend ? { sandbox: { backend: sandboxBackend,
          // A sub-agent's local server is bound by that sub-agent's delegation, not the root's.
          compilePolicy: async (session, targets, launchCwd, signal) => {
            const delegation = session.actorSessionId ? await resolveSessionDelegation(eventStore, session.actorSessionId as SessionId) : undefined;
            const internet = targets.network.some((target) => target.kind === "internet");
            const lan = targets.network.flatMap((target) => target.kind === "lan" ? [{ address: target.address, port: target.port }] : []);
            const base = { hostOwnedPorts: allHostOwnedPorts(), hostState: chiliStatePaths(chiliHome), chiliHome };
            if (!internet && !lan.length) return compileMcpSandboxPolicy(session, targets, launchCwd, signal, delegation, base);
            // Declared internet/LAN: one managed egress lease for this server process, closed after its tree ends (design §5.1, §7.2).
            const leaseId = `lease_mcp_${createId("mcp").replace(/[^A-Za-z0-9_-]/g, "")}`;
            const noProxy = targets.network.flatMap((target) => target.kind === "loopback" ? [`localhost:${target.port}`, `127.0.0.1:${target.port}`] : []);
            const lease = internet
              ? await egress.openGrant({ leaseId, mode: "internet", ...(lan.length ? { lanTargets: lan } : {}), ...(noProxy.length ? { noProxy } : {}) })
              : await egress.openGrant({ leaseId, mode: "lan", targets: lan, ...(noProxy.length ? { noProxy } : {}) });
            try {
              const policy = await compileMcpSandboxPolicy(session, targets, launchCwd, signal, delegation, { ...base,
                egressProxy: { port: lease.port, leaseId, mode: lease.mode, lanTargets: lan.map((target) => `${target.address}:${target.port}`) } });
              // A tree that has not confirmed its end gets its forwarding cut while the port stays reserved.
              return { policy, env: lease.env, release: () => lease.close(), sever: () => lease.sever() };
            } catch (error) {
              await lease.close().catch(() => undefined);
              throw error;
            }
          } } } : {}),
      resolveSession: options.resolveMcpSession ?? (async (actor) => {
        const ancestry = await resolveAgentAncestry(eventStore, actor);
        const session = await eventStore.session(actor);
        const settings = await permissions.settings(actor);
        return { rootSessionId: ancestry.rootSessionId, actorSessionId: actor, profile: settings.profile,
          restrictedDelegation: Boolean(session?.agent?.policy),
          revision: JSON.stringify([settings.revision, settings.globalRevision, session?.agent?.policy]) };
      }),
      guardianLifecycle: (event) => {
        if (event.type === "started") owner.registerGuardian(event.pid);
        else owner.unregisterGuardian(event.pid);
      },
      events: { publish: (event: RuntimeEvent) => eventStore.append(event) },
      createId,
      connectMode: options.mcpConnectMode ?? (options.deferMcpConnect === true ? "background" : "eager"),
    }, baseCommands);
    commands = mcpRuntime.commands;
    for (const toolRegistry of [registry, childRegistry]) {
      builtinTools.register(toolRegistry, createMcpStatusTool(mcpRuntime.control));
      builtinTools.register(toolRegistry, createMcpResourcesListTool(mcpRuntime.resources));
      builtinTools.register(toolRegistry, createMcpResourceReadTool(mcpRuntime.resources));
    }
    const unsubscribeRecovery = eventStore.subscribe((event) => {
      if (!recoveryIdle || !staleTurnRecoveryTimer || hostClosing) return;
      if (event.type !== "turn.started" && event.type !== "session.status_changed"
        && event.type !== "approval.requested" && event.type !== "session.input_queue_changed") return;
      recoveryIdle = false;
      clearTimeout(staleTurnRecoveryTimer);
      scheduleStaleTurnRecovery();
    });
    scheduleStaleTurnRecovery();

    let closePromise: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (closePromise) return closePromise;

      let resolveClose!: () => void;
      let rejectClose!: (error: unknown) => void;
      closePromise = new Promise<void>((resolvePromise, rejectPromise) => {
        resolveClose = resolvePromise;
        rejectClose = rejectPromise;
      });

      // Publish the one close promise before any shutdown call can synchronously
      // abort a model/tool and let its listener reenter close().
      hostClosing = true;
      unsubscribeRecovery();
      hooks?.abortPending();
      if (staleTurnRecoveryTimer) clearTimeout(staleTurnRecoveryTimer);
      staleTurnRecoveryTimer = undefined;
      const errors: unknown[] = [];
      const pendingDrains: Promise<unknown>[] = [];
      const startDrain = (operation: () => unknown): void => {
        try {
          pendingDrains.push(Promise.resolve(operation()));
        } catch (error) {
          errors.push(error);
        }
      };

      // Start every admission/abort path even if one of its peers throws
      // synchronously. The single cleanup actor below observes all outcomes.
      startDrain(() => service.shutdown("runtime_closed"));
      startDrain(() => childService.shutdown("runtime_closed"));
      startDrain(() => processes.close("runtime_closed"));
      startDrain(() => options.userInputQueue?.denyAll("Runtime closed while waiting for user input."));
      startDrain(() => approvals.closeAll("host_closed"));
      startDrain(() => staleTurnRecoveryRun?.catch(() => undefined));
      // Process trees first (foreground, background, MCP); proxy ports only once they have ended (round 6 §3).
      const reclaim = permissionCoordinator.reclaimAll(new Error("Stopped: the Chili Host is shutting down."), options.permissionReclaimTimeoutMs);

      const cleanupActor = (async (): Promise<void> => {
        const drainResults = await Promise.allSettled(pendingDrains);
        for (const result of drainResults) {
          if (result.status === "rejected") errors.push(result.reason);
        }
        const trees = await reclaim;
        // Cancelling a hook does not cancel an already started atomic file write.
        // Keep ownership until it settles so an old Host cannot overwrite a new one.
        for (const result of await Promise.allSettled(pendingModelSelectionWrites)) {
          if (result.status === "rejected") errors.push(result.reason);
        }
        let mcpConfirmed = true;
        try {
          await mcpRuntime?.close();
        } catch (error) {
          mcpConfirmed = false;
          errors.push(error);
        } finally {
          // Proxy ports a tree that did not confirm its end may still reach stay registered across processes
          // until those groups end (or the next Host start), so no other lease reuses them.
          const unconfirmed = [...trees.groups, ...(mcpRuntime?.unconfirmedProcessGroups() ?? [])];
          if (!trees.confirmed || !mcpConfirmed || unconfirmed.length) {
            try { holdHostOwnedPorts(egress.reservedPorts(), { chiliHome, groups: unconfirmed }); } catch (error) { errors.push(error); }
          }
          try { await egress.close(); } catch (error) { errors.push(error); }
          try {
            await classifier.drain();
            unsubscribeObserver();
            hooks?.close();
            try { await sqliteStore.flushInputMirrors(); } finally {
              sqliteStore.close();
              unsubscribeGuardians?.();
              owner.release();
            }
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) {
          throw new AggregateError(errors, "Chili Host shutdown encountered multiple errors");
        }
      })();
      void cleanupActor.then(resolveClose, rejectClose);
      return closePromise;
    };

    return {
      cwd,
      identity,
      store: sqliteStore,
      events: eventStore,
      approvals,
      runtime,
      service,
      agents,
      permissions,
      commands,
      mcp: mcpRuntime.control,
      recovery,
      ...(runtimeModelSelection ? { defaultModelSelection: runtimeModelSelection } : {}),
      ...(options.reasoningLevel !== undefined ? { defaultReasoningLevel: options.reasoningLevel } : {}),
      ...(options.serviceTier !== undefined ? { defaultServiceTier: options.serviceTier } : {}),
      async correctDeniedCall({ rootSessionId, callId, idempotencyKey }) {
        const begun = permissionCoordinator.beginCorrection(rootSessionId, callId, idempotencyKey);
        if ("message" in begun) return { status: begun.status, callId, message: begun.message };
        if (begun.status === "replayed") return { status: "replayed", callId, actorSessionId: begun.actorSessionId };
        try {
          const session = await eventStore.session(begun.actorSessionId);
          if (hostClosing || session?.status !== "active") throw new Error("The conversation that made this call is no longer active.");
          // The note is the actor's next input, from the user; the click itself runs nothing. Only a call in the
          // turn this note starts can use the correction, so it is bound to the note input before that turn calls a tool.
          const receipt = (session.agent ? childService : service).submitPromptAsync({ sessionId: begun.actorSessionId, text: begun.note,
            mode: "queue", submissionId: `approval-correction:${begun.approvalId}`, inputSource: "approval:correction" });
          if (!receipt.input) throw new Error("This conversation cannot receive the approval note.");
          begun.attachNote({ sessionId: begun.actorSessionId, inputId: receipt.input.inputId });
        } catch (error) {
          begun.rollback();
          return { status: "unavailable", callId, message: error instanceof Error ? error.message : String(error) };
        }
        return { status: "corrected", callId, actorSessionId: begun.actorSessionId };
      },
      correctableDenials: (rootSessionId) => permissionCoordinator.correctableDenials(rootSessionId),
      waitForAgents: () => childService.waitForIdle(),
      close,
    };
  } catch (error) {
    // Begin every abort path before waiting so dependent services can settle.
    hooks?.abortPending();
    const cleanup = await Promise.allSettled(initializationDrains.map((drain) => Promise.resolve().then(drain)));
    const errors: unknown[] = [error];
    for (const result of cleanup) {
      if (result.status === "rejected") errors.push(result.reason);
    }
    for (const result of await Promise.allSettled(pendingModelSelectionWrites)) {
      if (result.status === "rejected") errors.push(result.reason);
    }
    // MCP can be used by a settling tool; close it only after runtime drains.
    try {
      await cleanupMcp?.();
    } catch (closeError) {
      errors.push(closeError);
    }
    unsubscribeObserver();
    hooks?.close();
    try {
      try {
        await sqliteStore.flushInputMirrors();
      } finally {
        sqliteStore.close();
        unsubscribeGuardians?.();
        owner.release();
      }
    } catch (closeError) {
      errors.push(closeError);
    }
    if (errors.length > 1) throw new AggregateError(errors, "Chili Host initialization and cleanup failed");
    throw error;
  }
}

function nonNegativeDuration(value: number | undefined, fallback: number, name: string): number {
  const duration = value ?? fallback;
  if (!Number.isFinite(duration) || duration < 0) {
    throw new Error(`${name} must be a non-negative finite number`);
  }
  return duration;
}

function positiveDuration(value: number | undefined, fallback: number, name: string): number {
  const duration = value ?? fallback;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
  return duration;
}

async function readPersistedUserModelSelection(chiliHome: string): Promise<ModelSelection | undefined> {
  const selection = await readUserModelSelection({ chiliHome });
  if (!selection) return undefined;
  try {
    return resolveHostRuntimeModelSelection(restoreOpenAIModelSelection(selection), customProviderConfigPath(chiliHome));
  } catch {
    return undefined;
  }
}

function createSessionToolPolicyResolver(store: ObservableEventStore): ToolAccessPolicyResolver {
  return { async resolve(context) {
    const session = await store.session(context.sessionId);
    return session?.agent?.policy;
  } };
}

function agentExpansionPromptFragment(limits: HostAgentConfig): PromptFragment {
  return {
    id: "chili.agent-expansion", layer: "developer", source: "runtime", priority: 20,
    lifecycle: "stable", trust: "system",
    content: `Agent expansion limits: each agent may create at most ${limits.maxChildren} direct child identities in total, including completed or stopped children. Resume an existing agent to reuse its identity. The root is depth 0; the deepest allowed child is depth ${limits.maxDepth}. The Host runs at most ${limits.maxConcurrent} child-agent executions concurrently across all depths, excluding the root and parents waiting for descendants. These limits do not grant tools or override the delegation policy.`,
  };
}

function suspendAgentTool<Input>(
  tool: ChiliToolDefinition<Input>,
  limiter: LocalSubagentConcurrencyLimiter,
): ChiliToolDefinition<Input> {
  return { ...tool, execute: (input, context) => {
    return limiter.suspend(context.sessionId, () => tool.execute(input, context));
  } };
}

function createAgentExpansionToolPolicyResolver(
  store: ObservableEventStore,
  limits: HostAgentConfig,
): ToolAccessPolicyResolver {
  return { async resolve(context) {
    if (limits.maxChildren === 0 || limits.maxDepth === 0) return { deniedTools: ["agent_spawn"] };
    const ancestry = await resolveAgentAncestry(store, context.sessionId);
    return ancestry.depth >= limits.maxDepth ? { deniedTools: ["agent_spawn"] } : undefined;
  } };
}

function createDelegationToolPolicyResolver(
  gate: () => DelegationPolicyGate | undefined,
): ToolAccessPolicyResolver {
  return {
    async resolve(context) {
      const current = gate();
      if (!current || !(await current.isOff(context.sessionId))) return undefined;
      return { deniedTools: DELEGATION_OFF_DENIED_TOOL_NAMES };
    },
  };
}

function combineToolAccessPolicyResolvers(
  worker: ToolAccessPolicyResolver,
  delegation: ToolAccessPolicyResolver,
): ToolAccessPolicyResolver {
  return {
    async resolve(context) {
      const [workerPolicy, delegationPolicy] = await Promise.all([
        worker.resolve(context),
        delegation.resolve(context),
      ]);
      if (!workerPolicy) return delegationPolicy;
      if (!delegationPolicy) return workerPolicy;
      const deniedTools = uniqueStrings([
        ...(workerPolicy.deniedTools ?? []),
        ...(delegationPolicy.deniedTools ?? []),
      ]);
      const combined: ToolAccessPolicy = {
        ...workerPolicy,
        ...delegationPolicy,
        deniedTools,
        metadata: {
          ...workerPolicy.metadata,
          ...delegationPolicy.metadata,
        },
      };
      return combined;
    },
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function createDelegationToolController(service: RuntimeService): DelegationToolController {
  return {
    getDelegationConfig(context) {
      return service.getDelegationConfig(context.sessionId);
    },
    setDelegationPolicy(input, context) {
      return service.setDelegationPolicy({
        sessionId: context.sessionId,
        policy: input.policy,
      });
    },
  };
}

export async function buildHostPromptFragments(input: {
  cwd: string;
  skillRegistry: SkillRegistry;
  turn?: RuntimePromptTurnContext;
  homeDir?: string;
  chiliHome?: string;
  projectId?: string;
  projectRoot?: string;
}): Promise<PromptFragment[]> {
  const directories = await resolveChiliMemoryDirectories({
    cwd: input.cwd,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    ...(input.chiliHome ? { chiliHome: input.chiliHome } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
  });
  const base = chiliBasePromptFragment();
  const context: PromptFragment[] = [
    {
      ...base,
      content: [base.content, "", "Memory locations (directories may not exist):",
        `- Navigation root: ${JSON.stringify(directories.root)}`,
        `- Personal Markdown: ${JSON.stringify(directories.personal)}`,
        `- Current project Markdown: ${JSON.stringify(directories.project)}`,
      ].join("\n"),
      metadata: { memoryDirectories: directories },
    },
    {
      id: "chili.tools.code-mode",
      layer: "developer",
      source: "core",
      priority: 10,
      lifecycle: "stable",
      trust: "system",
      content: [
        "When code_mode is available, use it to combine tool calls with predictable JavaScript control flow and summarize intermediate results with text(...). Direct tool calls remain available for individual actions.",
        "Await dependent operations in order. Use Promise.allSettled for independent work and inspect every result; the host enforces tool concurrency limits. Await all work before returning.",
        "Host execution review and worker scope still apply to every nested call, including writes. A failed script does not roll back completed actions; inspect what ran before retrying.",
      ].join("\n"),
    },
  ];
  const skillsPrompt = formatAvailableSkillsPrompt(input.skillRegistry.list());
  if (skillsPrompt) {
    context.push({
      id: "chili.skills.catalog",
      layer: "contextual_user",
      source: "skills",
      priority: 100,
      lifecycle: "session",
      trust: "tool",
      content: skillsPrompt,
    });
  }
  const skillMentionFragments = await buildSkillMentionPromptFragments(input.skillRegistry, input.turn);
  context.push(...skillMentionFragments);
  return context;
}

export async function buildHostChildPromptFragments(input: {
  cwd: string;
  sessionId: SessionId;
  skillRegistry: SkillRegistry;
  store: ObservableEventStore;
  turn?: RuntimePromptTurnContext;
  homeDir?: string;
  chiliHome?: string;
  projectId?: string;
  projectRoot?: string;
}): Promise<PromptFragment[]> {
  return [
    ...(await buildHostPromptFragments({
      cwd: input.cwd,
      skillRegistry: input.skillRegistry,
      ...(input.turn ? { turn: input.turn } : {}),
      ...(input.homeDir ? { homeDir: input.homeDir } : {}),
      ...(input.chiliHome ? { chiliHome: input.chiliHome } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
    })),
    chiliChildRuntimeBasePromptFragment(),
  ];
}

function chiliChildRuntimeBasePromptFragment(): PromptFragment {
  return {
    id: "chili.child_runtime.base",
    layer: "base",
    source: "core",
    priority: 10,
    lifecycle: "stable",
    trust: "system",
    content:
      "You are a local Chili Agent. Work in the assigned repository scope, keep results concise, and return a clear final summary.",
  };
}

async function buildSkillMentionPromptFragments(
  skillRegistry: SkillRegistry,
  turn: RuntimePromptTurnContext | undefined,
): Promise<PromptFragment[]> {
  if (!turn) return [];
  const resolved = resolveSkillMentions({
    text: turn.text,
    ...(turn.skillMentions ? { mentions: turn.skillMentions } : {}),
    registry: skillRegistry,
  });
  const fragments: PromptFragment[] = [];
  for (const skill of resolved.skills) {
    const resources = await listSkillResourceFiles(skill.baseDir);
    fragments.push(skillBodyPromptFragment(skill, resources, needsPathSuffix(skill, resolved.skills)));
  }
  if (resolved.diagnostics.length > 0) fragments.push(skillMentionWarningsFragment(resolved.diagnostics));
  return fragments;
}

function skillBodyPromptFragment(skill: Skill, resources: SkillResourceListing, withPathSuffix: boolean): PromptFragment {
  return {
    id: `chili.skill.${promptFragmentIdPart(skill.name)}${withPathSuffix ? `.${shortHash(skill.filePath)}` : ""}`,
    layer: "contextual_user",
    source: "skills",
    priority: 30,
    lifecycle: "turn",
    trust: "tool",
    content: formatSkillBodyPrompt(skill, {
      resourceFiles: resources.files,
      resourcesTruncated: resources.truncated,
    }),
    metadata: {
      kind: "skill_body",
      name: skill.name,
      path: skill.filePath,
      baseDir: skill.baseDir,
      source: skill.source,
      skillFiles: resources.files.map((file) => file.path),
      skillFilesTruncated: resources.truncated,
      omittedHiddenSkillFiles: resources.omittedHidden,
      omittedLargeSkillFiles: resources.omittedLarge,
      omittedUnreadableSkillFiles: resources.omittedUnreadable,
    },
  };
}

function skillMentionWarningsFragment(diagnostics: readonly SkillMentionDiagnostic[]): PromptFragment {
  return {
    id: "chili.skill_mentions.warnings",
    layer: "contextual_user",
    source: "skills",
    priority: 31,
    lifecycle: "turn",
    trust: "tool",
    content: diagnostics.map((diagnostic) => `[skill mention warning] ${diagnostic.message}`).join("\n"),
    metadata: {
      kind: "skill_mention_warnings",
      count: diagnostics.length,
    },
  };
}

function needsPathSuffix(skill: Skill, skills: readonly Skill[]): boolean {
  return skills.filter((candidate) => candidate.name === skill.name).length > 1;
}

function promptFragmentIdPart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_");
}

function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 8);
}

function createToolRegistry(
  builtinTools: BuiltinToolCatalog,
  skillRegistryForCwd: (cwd: string) => Promise<SkillRegistry>,
  bashRunner: BashRunner,
  processes: ManagedProcessManager,
  runLimiter: LocalSubagentConcurrencyLimiter,
): InMemoryToolRegistry {
  const registry = new InMemoryToolRegistry();
  const register = (tool: ChiliToolDefinition) => builtinTools.register(registry, tool);
  const codeMode = createCodeModeTool();
  register({ ...codeMode, async execute(input, context) {
    try { return await codeMode.execute(input, context); }
    finally { await runLimiter.waitForResume(context.sessionId); }
  } });
  register(createReadFileTool({ defaultMaxBytes: DEFAULT_READ_MAX_BYTES, maxBytesLimit: READ_MAX_BYTES_LIMIT }));
  register(createReadImageTool());
  register(createPresentFileTool());
  register(createGlobTool());
  register(createGrepTool());
  register(createActivateSkillTool((context) => skillRegistryForCwd(context.cwd)));
  register(createEditTool());
  register(createWriteFileTool());
  register(createApplyPatchTool());
  register(createBashTool({ runner: bashRunner, processes }));
  register(createProcessTool(processes));
  register(createGitApplyPatchTool());
  register(createToolSearchTool(registry, { groups: CODING_TOOL_GROUPS }));
  return registry;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
  return items.length > 0 ? items : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
