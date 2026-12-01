import type { DesktopPromptImage } from "../shared/prompt-images.js";
import type { RuntimeSessionSummary } from "@chili/sdk";
import type {
  DesktopApprovalDecision,
  DesktopApprovalResolveResult,
  DesktopCreateSessionOptions,
  DesktopDirectoryListing,
  DesktopRuntimeFeatures,
  DesktopEventEnvelope,
  DesktopProjectFileEditor,
  DesktopProjectOpener,
  DesktopProviderChange,
  DesktopResponseMap,
  DesktopState,
  DiffScope,
  RuntimeSnapshot,
  SendMode,
  SessionListStatus,
} from "../shared/contracts.js";
import type {
  DelegationPolicy,
  DiscoverProviderModelsRequest,
  ModelSelection,
  ReasoningLevel,
  RuntimePermissionProfileId,
  RuntimePermissionUpdateOptions,
  ServiceTier,
  SessionUsageStats,
} from "@chili/protocol";

/**
 * The renderer's host boundary. A future paired/remote transport can implement
 * this interface without changing React components or importing Electron.
 */
export interface ControlTransport {
  sessionStats?(input: { sessionId: string; targetSessionId?: string }): Promise<SessionUsageStats>;
  conversationOutline?(input: Omit<Extract<import("../shared/contracts.js").DesktopRequest, { type: "conversation.outline" }>, "type">): Promise<DesktopResponseMap["conversation.outline"]>;
  conversationPage?(input: Omit<Extract<import("../shared/contracts.js").DesktopRequest, { type: "conversation.page" }>, "type">): Promise<DesktopResponseMap["conversation.page"]>;
  historyMessage?(input: Omit<Extract<import("../shared/contracts.js").DesktopRequest, { type: "conversation.message" }>, "type">): Promise<DesktopResponseMap["conversation.message"]>;
  historyContent?(input: Omit<Extract<import("../shared/contracts.js").DesktopRequest, { type: "conversation.content" }>, "type">): Promise<DesktopResponseMap["conversation.content"]>;
  historyTools?(input: Omit<Extract<import("../shared/contracts.js").DesktopRequest, { type: "conversation.tools" }>, "type">): Promise<DesktopResponseMap["conversation.tools"]>;
  forProject?(projectId: string): ControlTransport;
  activateProject?(projectId: string): Promise<DesktopState>;
  pinSession?(projectId: string, sessionId: string, title: string, pinned: boolean): Promise<DesktopState>;
  /** Forget the folder in the sidebar; switches to another folder first when it is active. */
  removeProject?(projectId: string): Promise<DesktopState>;
  revealProject?(projectId: string): Promise<DesktopResponseMap["project.reveal"]>;
  openProject?(projectId: string, app: DesktopProjectOpener): Promise<DesktopResponseMap["project.open"]>;
  openProjectFile?(input: { path: string; line?: number; app: DesktopProjectFileEditor }): Promise<DesktopResponseMap["project.openFile"]>;
  projectOpeners?(): Promise<DesktopProjectOpener[]>;
  state(): Promise<DesktopState>;
  selectWorkspace(): Promise<DesktopState>;
  listSessions(options?: { query?: string; status?: SessionListStatus }): Promise<RuntimeSessionSummary[]>;
  createSession(options?: DesktopCreateSessionOptions): Promise<DesktopResponseMap["sessions.create"]>;
  listModels(provider?: string): Promise<DesktopResponseMap["models.list"]>;
  listProviders?(): Promise<DesktopResponseMap["providers.list"]>;
  /** Apply one account or endpoint change and return the refreshed provider list. */
  changeProvider?(change: DesktopProviderChange): Promise<DesktopResponseMap["providers.change"]>;
  discoverProviderModels?(discovery: DiscoverProviderModelsRequest): Promise<DesktopResponseMap["providers.discover"]>;
  openProviderConfig?(): Promise<DesktopResponseMap["providers.config.open"]>;
  snapshot(sessionId: string): Promise<RuntimeSnapshot>;
  history?(sessionId: string, beforeEventId?: string): Promise<RuntimeSnapshot>;
  selectApprovalRoot?(sessionId?: string): Promise<boolean>;
  openSession(sessionId: string): Promise<RuntimeSnapshot>;
  resumeSession(sessionId: string): Promise<RuntimeSnapshot>;
  renameSession(sessionId: string, title: string): Promise<DesktopResponseMap["session.rename"]>;
  /** A new, independent conversation that starts from this one's history. */
  forkSession?(sessionId: string): Promise<DesktopResponseMap["session.fork"]>;
  archiveSession(sessionId: string): Promise<DesktopResponseMap["session.archive"]>;
  deleteSession(sessionId: string): Promise<DesktopResponseMap["session.delete"]>;
  sessionConfig(sessionId: string): Promise<DesktopResponseMap["session.config.get"]>;
  setModel(sessionId: string, modelSelection: ModelSelection): Promise<DesktopResponseMap["session.model.set"]>;
  setReasoning(sessionId: string, reasoningLevel: ReasoningLevel): Promise<DesktopResponseMap["session.reasoning.set"]>;
  setServiceTier(sessionId: string, serviceTier: ServiceTier): Promise<DesktopResponseMap["session.service-tier.set"]>;
  consumePermissionMigrationNotice(): Promise<boolean>;
  permissionConfig(): Promise<DesktopResponseMap["permissions.get"]>;
  setPermission(profile: RuntimePermissionProfileId, options?: RuntimePermissionUpdateOptions & { sessionId?: string; expectedRevision?: number; idempotencyKey?: string }): Promise<DesktopResponseMap["permissions.set"]>;
  /** Session loopback of one root conversation (design §5, N4). */
  setSessionLoopback(sessionId: string, enabled: boolean, condition: { expectedRevision: number; idempotencyKey?: string }): Promise<DesktopResponseMap["permissions.session-loopback.set"]>;
  setDelegation(sessionId: string, policy: DelegationPolicy): Promise<DesktopResponseMap["session.delegation.set"]>;
  reloadMcp(sessionId?: string): Promise<DesktopResponseMap["mcp.reload"]>;
  connectMcp?(server: string, sessionId?: string): Promise<DesktopResponseMap["mcp.connect"]>;
  disconnectMcp?(server: string, sessionId?: string): Promise<DesktopResponseMap["mcp.disconnect"]>;
  send(sessionId: string, text: string, mode: SendMode | "followup", images?: DesktopPromptImage[]): Promise<DesktopResponseMap["session.send"]>;
  cancelInput?(sessionId: string, inputId: string, expectedRevision: number): Promise<DesktopResponseMap["session.input.cancel"]>;
  stop(sessionId: string): Promise<DesktopResponseMap["session.stop"]>;
  sendAgent(sessionId: string, agentId: string, text: string, mode?: SendMode): Promise<DesktopResponseMap["agent.send"]>;
  stopAgent(sessionId: string, agentId: string): Promise<DesktopResponseMap["agent.stop"]>;
  resumeAgent(sessionId: string, agentId: string): Promise<DesktopResponseMap["agent.resume"]>;
  resolveUserInput(inputId: string, answers: Record<string, string[]>): Promise<DesktopResponseMap["user-input.resolve"]>;
  /** Decide one human approval card (design §6.1). */
  resolveApproval?(decision: DesktopApprovalDecision): Promise<DesktopApprovalResolveResult>;
  /** Let a model-denied action run once when it is re-sent unchanged (design §6.2). */
  correctDeniedCall?(rootSessionId: string, callId: string, idempotencyKey: string): Promise<DesktopResponseMap["tool-call.correct"]>;
  stopProcess?(sessionId: string, processId: string): Promise<DesktopResponseMap["process.stop"]>;
  runtimeFeatures?(): Promise<DesktopRuntimeFeatures>;
  completeResync(barrierId: string): Promise<DesktopResponseMap["events.resync.complete"]>;
  diff(scope: DiffScope, sessionId: string, turnId?: string): Promise<DesktopResponseMap["diff.get"]>;
  listProjectDirectory?(path: string): Promise<DesktopDirectoryListing>;
  readResult?(path: string): Promise<DesktopResponseMap["result.read"]>;
  subscribe(listener: (event: DesktopEventEnvelope) => void): () => void;
}
