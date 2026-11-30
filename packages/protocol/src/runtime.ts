import type { MessageId, SessionId, TurnId } from "./ids.js";

export const SESSION_TITLE_MAX_CHARS = 120;

/** Normalize and validate a user-visible session title at every runtime boundary. */
export function normalizeSessionTitle(title: string): string {
  if (typeof title !== "string") throw new TypeError("Session title must be a string.");
  const normalized = title.trim().replace(/\s+/gu, " ");
  if (!normalized) throw new TypeError("Session title cannot be empty.");
  if (normalized.length > SESSION_TITLE_MAX_CHARS) {
    throw new TypeError(`Session title must be ${SESSION_TITLE_MAX_CHARS} characters or fewer.`);
  }
  return normalized;
}

export type SessionRenderer = "desktop";

export interface ForkSessionInput {
  renderer?: SessionRenderer;
  sessionId: SessionId;
  title?: string;
}

export type RuntimeSessionStatus =
  | "idle"
  | "running"
  | "waiting_for_approval"
  | "cancelling"
  | "cancelled"
  | "failed";

export const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export const THINKING_LEVELS = REASONING_LEVELS;

export type ThinkingLevel = ReasoningLevel;

export const DELEGATION_POLICIES = ["off", "explicit", "proactive"] as const;

export type DelegationPolicy = (typeof DELEGATION_POLICIES)[number];

export const DELEGATION_POLICY_SOURCES = ["default", "reasoning_legacy", "session"] as const;

export type DelegationPolicySource = (typeof DELEGATION_POLICY_SOURCES)[number];

export interface RuntimeDelegationConfig {
  sessionId: SessionId;
  policy: DelegationPolicy;
  source: DelegationPolicySource;
}

export const SERVICE_TIERS = ["standard", "fast"] as const;

export type ServiceTier = (typeof SERVICE_TIERS)[number];

export interface ModelSelection {
  provider: string;
  model: string;
}

export interface RuntimeSkillMention {
  name: string;
  path?: string;
}

export interface RuntimeModelCapabilities {
  streaming?: boolean;
  reasoning?: boolean;
  toolCalls?: boolean;
  toolCallDeltas?: boolean;
  usage?: boolean;
  responseId?: boolean;
}

export const RUNTIME_MODEL_AUTH_SOURCES = ["none", "environment", "api_key", "oauth"] as const;
export type RuntimeModelAuthSource = (typeof RUNTIME_MODEL_AUTH_SOURCES)[number];

export interface RuntimeModelDescriptor extends ModelSelection {
  displayName?: string;
  providerDisplayName?: string;
  /** A non-secret label for the effective model connection or profile. */
  connectionLabel?: string;
  /** The effective credential source, without credential material. */
  authSource?: RuntimeModelAuthSource;
  /** A sanitized endpoint origin. It must not contain userinfo, path, query, or fragment data. */
  endpoint?: string;
  available?: boolean;
  capabilities?: RuntimeModelCapabilities;
  inputCapabilities?: string[];
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  reasoningLevels?: ReasoningLevel[];
  serviceTiers?: ServiceTier[];
  default?: boolean;
}

export const RUNTIME_MODEL_ORIGINS = ["catalog", "custom", "unregistered"] as const;

export type RuntimeModelOrigin = (typeof RUNTIME_MODEL_ORIGINS)[number];

export interface RuntimeModelEffectiveLimits {
  contextWindowTokens?: number;
  requestMaxOutputTokens?: number;
  inputCapabilities?: string[];
}

export interface RuntimeModelConfig {
  sessionId: SessionId;
  availableReasoningLevels: ReasoningLevel[];
  models: RuntimeModelDescriptor[];
  modelSelection?: ModelSelection;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: ServiceTier;
  modelOrigin?: RuntimeModelOrigin;
  effectiveLimits?: RuntimeModelEffectiveLimits;
  suggestedModel?: ModelSelection;
}

export const RUNTIME_PERMISSION_PROFILE_IDS = ["request-approval", "auto-review", "full-access"] as const;

export type RuntimePermissionProfileId = (typeof RUNTIME_PERMISSION_PROFILE_IDS)[number];

export interface RuntimePermissionProfileDescriptor {
  id: RuntimePermissionProfileId;
  label: string;
  description: string;
  current: boolean;
  disabledReason?: string;
}

export interface RuntimeClassifierSettings {
  enabled: boolean;
  fastPath: boolean;
  threshold: number;
}

export const DEFAULT_CLASSIFIER_SETTINGS: Readonly<RuntimeClassifierSettings> = Object.freeze({
  enabled: false, fastPath: false, threshold: 0.99,
});

export const PERMISSION_MIGRATION_NOTICE = "读取和工作区内操作不再审查；越界动作才会送审";

/**
 * Whether restricted modes can launch Bash on this host (design §8, §10).
 * When `available` is false, request-approval and auto-review refuse Bash and
 * clients point the person at full access.
 */
export interface RuntimeSandboxBackendStatus {
  /** Backend id such as `macos-seatbelt`, or `none` when the platform has no backend. */
  backend: string;
  available: boolean;
  disabledReason?: string;
}

/**
 * The notice every client shows when restricted Bash is off (design §8): the
 * two restricted modes need a working sandbox backend; Full Access does not.
 */
export function bashDisabledNoticeText(backend: RuntimeSandboxBackendStatus | undefined, profile: RuntimePermissionProfileId | undefined): string | undefined {
  if (!backend || backend.available || !profile || profile === "full-access") return undefined;
  return `Bash 已停用：${backend.disabledReason?.trim() || "这台机器没有可用的沙箱后端"}，可切换到完全访问`;
}

/** What switching to Full Access turns off, for every client's confirmation. */
export const FULL_ACCESS_CONFIRMATION_TEXT = "开启后，Chili 会关闭沙箱、硬禁令和所有审批，按当前用户的系统权限直接执行所有操作，包括修改和删除文件、运行任意命令、访问网络。";

export interface RuntimePermissionSnapshot {
  profile: RuntimePermissionProfileId;
  reviewInstructions: string;
  reviewerModel?: ModelSelection;
  classifier: RuntimeClassifierSettings;
  /**
   * Session loopback (design §5, N4): commands this root conversation starts may
   * reach local loopback services. Only ever set on a root session's own
   * snapshot; never part of the personal default and never forked.
   */
  allowSessionLoopback?: boolean;
}

/** What the session loopback switch opens on this host's sandbox backend. */
export interface RuntimeSessionLoopbackScope {
  connect: boolean;
  listen: boolean;
  /** A platform-specific remark shown next to the switch (none today: every platform connects only). */
  note?: string;
  /**
   * Chili listeners on ports outside its reserved ranges (a user-chosen serve or
   * remote-control port): commands that started before such a listener could
   * reach it. Clients show it next to the switch.
   */
  warning?: string;
}

/** The confirmation every client shows before turning session loopback on. */
export const SESSION_LOOPBACK_CONFIRMATION_TEXT = "这会放行本机回环上的其他服务（数据库、开发服务器等），公网、局域网和 Unix socket 仍需单独审批；会话结束后自动失效";
/** Decisions §8: what the switch covers, the same on every platform; listening is a per-command request. */
export const SESSION_LOOPBACK_SCOPE_TEXT = "只放行连接本机服务；启动监听需另行申请";

/** The description every client shows next to the switch: its scope, plus any warning from the Host. */
export function sessionLoopbackDescription(scope: RuntimeSessionLoopbackScope | undefined): string {
  return `${SESSION_LOOPBACK_SCOPE_TEXT}${scope?.note ? `；${scope.note}` : ""}${scope?.warning ? `。${scope.warning}` : ""}`;
}

export interface PermissionWriteCondition {
  expectedRevision: number;
  idempotencyKey: string;
}

export interface RuntimePermissionConfig {
  rootSessionId?: SessionId;
  revision?: number;
  globalRevision?: number;
  classifier?: RuntimeClassifierSettings;
  migrationNoticePending?: boolean;
  /** Restricted-mode Bash backend; absent when the host has not probed it yet. */
  backendCapabilities?: RuntimeSandboxBackendStatus;
  /** Root session only: whether session loopback is on, and what it opens here. */
  allowSessionLoopback?: boolean;
  sessionLoopback?: RuntimeSessionLoopbackScope;
  profile: RuntimePermissionProfileId;
  profiles: RuntimePermissionProfileDescriptor[];
  reviewInstructions: string;
  defaultReviewInstructions: string;
  reviewerModel?: ModelSelection;
}

/** Versioned scoped responses. The legacy GET may omit these fields. */
export interface RuntimeVersionedPermissions extends RuntimePermissionConfig {
  revision: number;
  globalRevision: number;
  classifier: RuntimeClassifierSettings;
}

export interface RuntimePermissionDefaults extends RuntimeVersionedPermissions {
  migrationNoticePending: boolean;
}

export interface RuntimeSessionPermissions extends RuntimeVersionedPermissions {
  rootSessionId: SessionId;
  /**
   * The latest change is recorded but its reclaim did not finish (a step failed
   * or a process tree did not stop in time); retrying the same change continues it.
   */
  tighteningIncomplete?: string;
}

export interface RuntimePermissionUpdateOptions {
  classifier?: RuntimeClassifierSettings;
  reviewInstructions?: string;
  /** null resets the reviewer to the host-selected default model. */
  reviewerModel?: ModelSelection | null;
}

export type RuntimeCommandSource = "project" | "user" | "mcp" | "builtin";

export type RuntimeCommandArgumentMode = "none" | "optional" | "required" | "variadic";

export type RuntimeCommandSelectionMode = "execute" | "complete" | "drilldown";

export type RuntimeCommandConcurrency = "allow" | "deny";

export type RuntimeCommandExecutionTarget = "client" | "runtime" | "prompt";

export interface RuntimeCommandNode {
  id: string;
  name: string;
  path: string;
  title: string;
  description: string;
  group: string;
  source: RuntimeCommandSource;
  argumentMode: RuntimeCommandArgumentMode;
  argumentHint: string;
  selectionMode: RuntimeCommandSelectionMode;
  concurrency: RuntimeCommandConcurrency;
  hidden: boolean;
  enabled: boolean;
  disabledReason?: string;
  executionTarget: RuntimeCommandExecutionTarget;
  children: RuntimeCommandNode[];
}

export interface RuntimeCommandDiagnostic {
  level: "warning" | "error";
  code: string;
  message: string;
  path?: string;
  filePath?: string;
  commandIds?: string[];
  origins?: string[];
}

export interface RuntimeCommandCatalog {
  roots: RuntimeCommandNode[];
  diagnostics: RuntimeCommandDiagnostic[];
}

export interface RuntimeCommandInvocation {
  sessionId?: SessionId;
  commandId: string;
  args?: string;
  cwd?: string;
}

export type RuntimeMcpServerStatus =
  | "unknown"
  | "disabled"
  | "stopped"
  | "starting"
  | "running"
  | "error"
  | "auth_required";

export type RuntimeMcpTransport = "stdio" | "http" | "sse";

export interface RuntimeMcpServerAuthState {
  required: boolean;
  authenticated?: boolean;
  provider?: string;
  scopes?: string[];
  error?: string;
}

export interface RuntimeMcpServerDescriptor {
  name: string;
  status: RuntimeMcpServerStatus;
  enabled: boolean;
  transport?: RuntimeMcpTransport;
  command?: string;
  args?: string[];
  url?: string;
  description?: string;
  auth?: RuntimeMcpServerAuthState;
  toolCount?: number;
  error?: string;
  updatedAt?: number;
}

export interface RuntimeMcpSummary {
  total: number;
  running: number;
  disabled: number;
  authRequired: number;
  errored: number;
}

export interface RuntimeMcpListResponse {
  servers: RuntimeMcpServerDescriptor[];
}

export interface RuntimeMcpStatusResponse {
  servers: RuntimeMcpServerDescriptor[];
  summary: RuntimeMcpSummary;
}

export interface RuntimeMcpReloadResponse {
  reloaded: boolean;
  servers: RuntimeMcpServerDescriptor[];
  errors: RuntimeMcpReloadError[];
}

export interface RuntimeMcpReloadError {
  server?: string;
  message: string;
}

export interface RuntimeMcpAddServerRequest {
  name: string;
  transport?: RuntimeMcpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  enabled?: boolean;
}

export interface RuntimeMcpRemoveServerResponse {
  server: string;
  removed: boolean;
}

export interface RuntimeMcpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

export interface RuntimeMcpToolsResponse {
  server: string;
  tools: RuntimeMcpToolDescriptor[];
}

export interface RuntimeMcpAuthRequest {
  callbackUrl?: string;
  scopes?: string[];
}

export interface RuntimeMcpAuthResponse {
  server: string;
  status: "authenticated" | "pending" | "unsupported";
  url?: string;
  message?: string;
}

export interface RuntimeMcpLogoutResponse {
  server: string;
  loggedOut: boolean;
}

export interface RuntimeMcpScopeInput {
  sessionId?: SessionId;
  cwd?: string;
}

export interface RuntimeMcpControlService {
  list(input?: RuntimeMcpScopeInput): Promise<RuntimeMcpListResponse>;
  status?(input?: RuntimeMcpScopeInput): Promise<RuntimeMcpStatusResponse>;
  get?(server: string, input?: RuntimeMcpScopeInput): Promise<RuntimeMcpServerDescriptor | undefined>;
  reload?(input?: RuntimeMcpScopeInput): Promise<RuntimeMcpReloadResponse>;
  connect?(server: string, input?: RuntimeMcpScopeInput): Promise<RuntimeMcpServerDescriptor>;
  disconnect?(server: string, input?: RuntimeMcpScopeInput): Promise<RuntimeMcpServerDescriptor>;
  add?(input: RuntimeMcpAddServerRequest): Promise<RuntimeMcpServerDescriptor>;
  remove?(server: string): Promise<RuntimeMcpRemoveServerResponse>;
  tools?(server: string, input?: RuntimeMcpScopeInput): Promise<RuntimeMcpToolsResponse>;
  auth?(server: string, input?: RuntimeMcpAuthRequest, scope?: RuntimeMcpScopeInput): Promise<RuntimeMcpAuthResponse>;
  logout?(server: string, scope?: RuntimeMcpScopeInput): Promise<RuntimeMcpLogoutResponse>;
}

export type RuntimeCommand =
  | RuntimeCreateSessionCommand
  | RuntimeSubmitPromptCommand
  | RuntimeInterruptCommand
  | RuntimeArchiveSessionCommand;

export interface RuntimeCreateSessionCommand {
  type: "session.create";
  sessionId?: SessionId;
  cwd: string;
}

export interface RuntimeSubmitPromptCommand {
  type: "session.prompt";
  sessionId: SessionId;
  text: string;
  skillMentions?: RuntimeSkillMention[];
  maxTurns?: number;
  modelSelection?: ModelSelection;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: ServiceTier;
}

export interface RuntimeInterruptCommand {
  type: "session.interrupt";
  sessionId: SessionId;
  reason?: string;
}

export interface RuntimeArchiveSessionCommand {
  type: "session.archive";
  sessionId: SessionId;
}

export interface RuntimeStatusPayload {
  sessionId: SessionId;
  status: RuntimeSessionStatus;
  turnId?: TurnId;
  reason?: string;
}

export interface ModelUsage {
  /** Non-cached input tokens. Cached reads and writes are reported separately. */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  totalTokens?: number;
  raw?: unknown;
}

export interface ModelStepTiming {
  requestStartedAt: number;
  firstTokenAt?: number;
  streamEndedAt: number;
}

export interface ModelMetadataPayload {
  /** Present on the successful terminal stream observation. */
  timing?: ModelStepTiming;
  contextBreakdown?: NonNullable<import("./session-usage.js").SessionUsageStats["context"]>["breakdown"];
  turnId: TurnId;
  provider?: string;
  model?: string;
  responseId?: string;
  usage?: ModelUsage;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
}

export interface RuntimeSessionRef {
  sessionId: SessionId;
}

export interface RuntimePromptAccepted {
  status: "accepted";
  sessionId: SessionId;
  input?: import("./session-input.js").RuntimeSessionInput;
  queue?: import("./session-input.js").RuntimeInputQueue;
}

export interface RuntimeInterruptResult {
  interrupted: boolean;
}

export type RuntimePromptResult =
  | {
      status: "completed";
      turns: RuntimeTurnResult[];
      finishReason?: string;
    }
  | {
      status: "failed" | "cancelled" | "max_turns";
      turns: RuntimeTurnResult[];
      error?: RuntimeError;
      finishReason?: string;
    };

export type RuntimeTurnResult =
  | {
      status: "completed";
      turnId: TurnId;
      assistantMessageId: MessageId;
      finishReason?: string;
    }
  | {
      status: "failed" | "cancelled";
      turnId: TurnId;
      assistantMessageId?: MessageId;
      error: RuntimeError;
    };

export interface RuntimeError {
  name: string;
  message: string;
}
