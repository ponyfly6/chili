import type {
  RuntimeEvent,
  ModelSelection,
  EventEnvelope,
  SessionId,
  SnapshotId,
  TimestampMs,
  ToolCallId,
  ToolDefinition,
  ToolExecutionContext,
  ToolResult,
  TurnId,
} from "@chili/protocol";
import type { BuiltinToolCatalog } from "./executor.js";
import type { DirectWriteAuthority } from "./direct-write-targets.js";
import type { FileReadStateStore } from "./file-read-state.js";
import type { HelperProcessLauncher } from "./helper-launcher.js";
import type { ToolDispatchScope, ToolReviewFailureGuard } from "./dispatch-scope.js";
import type { ExecutionPermissionBinding, ExecutionPlan } from "./execution-plan/plan.js";
import type { BashSandboxRequest, PermissionTargets, PlanRefusalKind, SandboxProtectedObject } from "./sandbox/contract.js";
import type { ExecutionGrant, ExecutionPermit, ExecutionPermitIssuer, ToolReviewSource } from "./execution-plan/permit.js";

export type { ToolReviewSource } from "./execution-plan/permit.js";

export type ValidationResult<Input> =
  | { ok: true; value: Input }
  | { ok: false; message: string };

export interface ChiliToolDefinition<Input = any, Output extends ToolResult = ToolResult>
  extends Omit<ToolDefinition<Input, Output>, "execute"> {
  aliases?: string[];
  searchHint?: string;
  alwaysLoad?: boolean;
  shouldDefer?: boolean;
  interruptBehavior?: "cancel" | "block";
  maxResultOutputBytes?: number;
  /** Stable identity for contextual tools whose handler is recreated on lookup. */
  revision?: string;
  /** Trusted host declaration; remote annotations must not populate this field. */
  resourcePolicy?: "filesystem" | "process" | "internal";
  /** Explicit host opt-in for calls made by an isolated orchestration script. */
  codeMode?: boolean;
  /** Host-assigned trust classification; external schemas validate in a terminable worker. */
  inputSchemaSource?: "external";
  /** Describes structuredData, not the human-readable output preview. */
  outputSchema?: unknown;
  /** An orchestrator does not hold its child tools' execution permit. */
  isOrchestrator?: boolean;
  /**
   * Trusted host declaration: the tool's backend consumes the execution permit
   * itself at its last pre-effect boundary (for Bash: immediately before spawn).
   * Otherwise the executor consumes it right before calling `execute`.
   */
  consumesPermit?: boolean;
  /**
   * Trusted host declaration for process launchers: the exact launch and the
   * permission request described by this validated input. Honored for
   * host-registered built-ins only.
   */
  describeShell?(input: Input, context: ToolRegistryContext): Promise<ToolShellDescription> | ToolShellDescription;
  isReadOnly?: ToolBooleanPredicate<Input>;
  isConcurrencySafe?: ToolBooleanPredicate<Input>;
  isDestructive?: ToolBooleanPredicate<Input>;
  validate?(input: unknown, context?: ToolRegistryContext): Promise<ValidationResult<Input>> | ValidationResult<Input>;
  /** Resolve trusted resource identities without performing the operation. */
  prepareInput?(input: Input, context: ToolRegistryContext): Promise<Input> | Input;
  /** Resource identities for scope enforcement and snapshots; never bypasses execution review. */
  resources?(input: Input): false | ToolResourceSpec;
  execute(input: Input, context: ChiliToolExecutionContext): Promise<Output>;
}

export interface ToolShellDescription {
  command: string;
  /** Canonical absolute working directory used by the launch. */
  cwd: string;
  background: boolean;
  env?: Readonly<Record<string, string>>;
  sandbox: BashSandboxRequest;
  justification?: string;
  targets: PermissionTargets;
}

export interface ToolResourceSpec {
  permission?: string;
  patterns: string[];
  metadata?: Record<string, unknown>;
}

export type ToolResourceSpecWithDefaults = Required<ToolResourceSpec>;

export type ToolBooleanPredicate<Input = any> = boolean | ((input: Input) => boolean | Promise<boolean>);

export interface PersistedToolOutputRegistration {
  relativePath: string;
  bytes: number;
  originalBytes: number;
  limitBytes: number;
  truncated: boolean;
}

export interface ChiliToolExecutionContext extends ToolExecutionContext {
  outputArtifactId: ToolCallId;
  /** Backend-enforced resource constraints; model review is not an isolation boundary. */
  executionPolicy?: ToolAccessPolicy;
  /** Trusted effective caller grants, denials and scopes for delegated authority. */
  callerToolPolicy?: ToolAccessPolicy;
  /** Recheck revocation after waiting on a resource lock, immediately before effects. */
  assertCurrentAuthorization?: () => Promise<void>;
  /** Host-issued one-time permit for this call; a runner may consume it but never widen it. */
  permit?: ExecutionPermit;
  /** Who admitted this call (policy, human, model, …). */
  reviewSource?: ToolReviewSource;
  currentResourceDenials?: () => Promise<ToolResourceDenials | undefined>;
  assertFileResourceAccess?: (paths: readonly string[], access: "read" | "write") => Promise<void>;
  /** Host-compiled direct-write authority (approved Δ.write, full access); absent means workspace-only writes. */
  directWriteAuthority?: DirectWriteAuthority;
  /** Chili's own state under `CHILI_HOME`, which direct writes never open (shared with the OS sandbox). */
  protectedState?: readonly SandboxProtectedObject[];
  /** Starts fixed `rg`/Git helpers for this call; restricted plans inject their SandboxBackend launcher. */
  launchHelperProcess?: HelperProcessLauncher;
  fileReads?: FileReadStateStore;
  visibleTools?: () => Promise<ChiliToolDefinition[]> | ChiliToolDefinition[];
  /** Discovery records model exposure, never grants execution authority. */
  loadTools?: (names: readonly string[]) => Promise<string[]>;
  invocationMode?: "direct" | "code";
  invokeTool?: (name: string, input: unknown, signal?: AbortSignal, onApprovalWait?: () => () => void) => Promise<ToolResult>;
  persistedOutputLimits?: {
    maxBytes?: number;
    maxDirectoryBytes?: number;
  };
  registerPersistedOutput(output: PersistedToolOutputRegistration): Promise<void>;
}

export interface ToolRegistryEntry {
  tool: ChiliToolDefinition;
  source?: string;
}

export interface ToolRegistryRegisterOptions {
  source?: string;
  replace?: boolean;
}

export interface ToolRegistrySelector {
  source?: string;
  namePrefix?: string;
}

export interface ToolRegistryListOptions {
  /** Defaults to true. Model exposure is selected separately from the execution catalog. */
  includeDeferred?: boolean;
}

export interface ToolRegistryContext {
  sessionId: SessionId;
  turnId: TurnId;
  cwd: string;
}

export type ContextualToolProvider = (
  context: ToolRegistryContext,
) => Promise<readonly ChiliToolDefinition[]> | readonly ChiliToolDefinition[];

export interface ToolRegistry {
  /** Opaque identity of the current static registration; replacements receive a new id. */
  getRegistrationId?(name: string): symbol | undefined;
  getRevision?(): number;
  register(tool: ChiliToolDefinition, options?: ToolRegistryRegisterOptions): void;
  get(name: string): ChiliToolDefinition | undefined;
  list(options?: ToolRegistryListOptions): ChiliToolDefinition[];
  entries?(options?: ToolRegistryListOptions): ToolRegistryEntry[];
  getForContext?(name: string, context: ToolRegistryContext): Promise<ChiliToolDefinition | undefined>;
  listForContext?(
    context: ToolRegistryContext,
    options?: ToolRegistryListOptions,
  ): Promise<ChiliToolDefinition[]>;
}

export interface MutableToolRegistry extends ToolRegistry {
  unregister(name: string): boolean;
  unregisterMatching(selector: ToolRegistrySelector): ChiliToolDefinition[];
  unregisterSource(source: string): ChiliToolDefinition[];
  replaceMatching(selector: ToolRegistrySelector, tools: readonly ChiliToolDefinition[], options?: ToolRegistryRegisterOptions): ChiliToolDefinition[];
  replaceSource(source: string, tools: readonly ChiliToolDefinition[]): ChiliToolDefinition[];
  replaceContextualSource(source: string, provider: ContextualToolProvider): void;
  unregisterContextualSource(source: string): boolean;
}

export interface ToolEventSink {
  publish(event: RuntimeEvent): Promise<void>;
}

/** The host reviews the exact immutable operation prepared by the executor. */
export interface ToolReviewRequest {
  /** Host-only reroute of an expired score for this same prepared call. */
  readonly fullReviewOnly?: true;
  /** Selection of the issuing model. Null explicitly selects the task router default. */
  readonly modelSelection?: ModelSelection | null;
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly callId: ToolCallId;
  readonly parentCallId?: ToolCallId;
  readonly toolName: string;
  readonly toolDescription: string;
  readonly risk: ChiliToolDefinition["risk"];
  readonly input: unknown;
  readonly cwd: string;
  /** Present only for an exact, host-registered built-in definition. */
  readonly builtin?: {
    readonly staticallyReadOnly: boolean;
    readonly resourcePolicy?: ChiliToolDefinition["resourcePolicy"];
  };
  readonly resources?: ToolResourceSpecWithDefaults;
  /** Immutable effective-permission plan built by the executor (design §2). */
  readonly plan?: ExecutionPlan;
}

export interface ToolReviewResult {
  decision: "allow" | "deny";
  source?: ToolReviewSource;
  reason?: string;
  /** Why the execution gate refused before any review (a `policy` denial), e.g. `hard_deny`. */
  refusal?: PlanRefusalKind;
  /** Host-only digest of the prepared plan and exact increments covered by a classifier winner. */
  classifierActionKey?: string;
  /** Revalidate at each pre-effect boundary. */
  assertCurrent?: () => Promise<void>;
  /** Host-issued, unforgeable one-time permit bound to the reviewed plan. */
  permit?: ExecutionPermit;
}

/** Result of the pre-slot authorization step (human approval waits here). */
export type ToolPreauthorization =
  | { decision: "deny"; source?: ToolReviewSource; reason?: string; refusal?: PlanRefusalKind }
  | { decision: "continue"; token?: unknown };

export interface ToolPreauthorizationHooks {
  /**
   * Called when a human wait starts: the call gives up its dispatch slot and
   * code_mode pauses its deadline. The returned function ends the wait and
   * re-acquires the slot; await it before deciding.
   */
  approvalWait?: () => Promise<(options?: { reacquire?: boolean }) => Promise<void>>;
}

export interface ToolExecutionGate {
  /**
   * Optional step that runs before the call takes a dispatch slot or file lock
   * and outside module review timeouts (design §2.2 step 2).
   */
  preauthorize?(request: ToolReviewRequest, signal?: AbortSignal, hooks?: ToolPreauthorizationHooks, failures?: ToolReviewFailureGuard): Promise<ToolPreauthorization>;
  review(request: ToolReviewRequest, signal?: AbortSignal, failures?: ToolReviewFailureGuard, preauthorization?: unknown): Promise<ToolReviewResult>;
}

/** Host-resolved identity facts for an execution plan. */
export interface ExecutionPlanIdentityFacts {
  callSeq?: number;
  rootSessionId: SessionId;
  rootTurnId: TurnId;
  delegationChain: readonly SessionId[];
  actorLabel?: string;
}

export type ToolLifecyclePhase =
  | "starting"
  | "validating"
  | "authorizing"
  | "reviewing"
  | "snapshotting"
  | "executing"
  | "processing_result"
  | "publishing_result"
  | "completed";

/** A copied operation description, never an execution capability. */
export interface ToolLifecycleContext {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly callId: ToolCallId;
  readonly parentCallId?: ToolCallId;
  readonly providerCallId?: string;
  readonly toolName: string;
  readonly cwd: string;
  /** Prepared input when available; otherwise a bounded attempted input. */
  readonly input: unknown;
  readonly invocationMode: "direct" | "code";
  readonly prepared: boolean;
  readonly toolDescription?: string;
  readonly risk?: ChiliToolDefinition["risk"];
  readonly resources?: ToolResourceSpecWithDefaults;
}

/** Executor-owned facts, including failures after an effect has already succeeded. */
export interface ToolLifecycleOutcome {
  readonly context: ToolLifecycleContext;
  readonly phase: ToolLifecyclePhase;
  readonly handlerEntered: boolean;
  readonly executionSucceeded: boolean;
  readonly status: "completed" | "failed" | "blocked" | "cancelled";
  readonly startedAt: TimestampMs;
  readonly endedAt: TimestampMs;
  readonly durationMs: number;
  /** The returned presentation, after optional content processing. */
  readonly result?: ToolResult;
  /** The canonical tool result, before presentation processing. */
  readonly canonicalResult?: ToolResult;
  readonly error?: Error;
  readonly resultProcessingError?: Error;
}

export interface ToolLifecycleHooks {
  /** Transform title/output/content only, after canonical artifact processing. */
  processResult?(context: ToolLifecycleContext, result: ToolResult, signal: AbortSignal): Promise<ToolResult>;
  /** Synchronous observation after permits are released; failures cannot change the outcome. */
  ended?(outcome: ToolLifecycleOutcome): void;
}

/** A host/runtime refusal or cancellation before entering tool execution. */
export interface ToolNonExecutionOutcome {
  status: "failed" | "blocked" | "cancelled";
  error: unknown;
  phase?: ToolLifecyclePhase;
}

export interface ToolExecutorOptions {
  registry: ToolRegistry;
  builtinTools?: BuiltinToolCatalog;
  events: ToolEventSink;
  gate: ToolExecutionGate;
  lifecycle?: ToolLifecycleHooks;
  policyResolver?: ToolAccessPolicyResolver;
  snapshotProvider?: SnapshotProvider;
  snapshotPolicy?: SnapshotPolicy;
  fileReadState?: FileReadStateStore;
  maxResultOutputBytes?: number;
  maxPersistedOutputBytes?: number;
  maxPersistedOutputDirectoryBytes?: number;
  createId?: (prefix: string) => string;
  now?: () => TimestampMs;
  executionContext?: <T>(operation: () => T) => T;
  /** Host resolver for the root session, root turn and delegation chain of a call. */
  resolvePlanIdentity?: (input: { sessionId: SessionId; turnId: TurnId; callId: ToolCallId; parentCallId?: ToolCallId }) => Promise<ExecutionPlanIdentityFacts>;
  /** Host permit authority shared with the gate and process backends. */
  permits?: ExecutionPermitIssuer;
  /**
   * The root session's permission mode and revisions, captured when a call is
   * prepared (before it waits for a dispatch slot) and bound into its plan.
   */
  permissionBinding?: (sessionId: SessionId) => Promise<ExecutionPermissionBinding>;
  /** Host launcher for a call's fixed `rg`/Git helpers, compiled from its permit (restricted modes). */
  helperLauncher?: (grant: ExecutionGrant) => HelperProcessLauncher | undefined;
  /**
   * Chili's own state under `CHILI_HOME` (`chiliHomeProtectedObjects`), read for each call with the
   * call's tree write roots (inside one, the whole of CHILI_HOME except memory/ is protected).
   */
  protectedState?: (scope: { writeRoots: readonly string[] }) => readonly SandboxProtectedObject[];
}

export interface ExecuteToolInput {
  sessionId: SessionId;
  turnId: TurnId;
  callId?: ToolCallId;
  providerCallId?: string;
  toolName: string;
  input: unknown;
  cwd: string;
  policy?: ToolAccessPolicy;
  signal?: AbortSignal;
  prepared?: PreparedToolCall;
  parentCallId?: ToolCallId;
  dispatchScope?: ToolDispatchScope;
  /** Trusted catalog snapshot held by the parent orchestration call. */
  catalogTool?: ChiliToolDefinition;
  catalogRevision?: number;
  /** Supplied by an orchestrator to pause its own budget while a nested call waits for a human. */
  onApprovalWait?: () => () => void;
}

export interface PreparedToolCall {
  readonly toolName: string;
  readonly validatedInput: unknown;
  readonly registryRevision?: number;
  readonly isConcurrencySafe: boolean;
}

export interface ToolPolicyContext {
  sessionId: SessionId;
  turnId?: TurnId;
  cwd: string;
}

export interface ToolAccessPolicy {
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
  /** Delegated read upper bound (design §2.1): absent inherits the parent's, an empty list grants no file reads. */
  read?: readonly string[];
  writeScope?: readonly string[];
  executeScope?: readonly string[];
  /** Delegable network increments (target keys, kinds or `*`); undefined inherits the parent cap. */
  network?: readonly string[];
  /** Delegable write roots outside the workspace (absolute paths or `*`); undefined inherits. */
  extraWrite?: readonly string[];
  metadata?: Record<string, unknown>;
}

/** Explicit filesystem denials shared by direct tools and enforcing process backends. */
export interface ToolResourceDenials {
  readPaths: readonly string[];
  writePaths: readonly string[];
}

export interface ToolAccessPolicyResolver {
  resolve(context: ToolPolicyContext): Promise<ToolAccessPolicy | undefined> | ToolAccessPolicy | undefined;
}

export type ExecuteToolResult =
  | { status: "completed"; callId: ToolCallId; result: ToolResult }
  | { status: "failed"; callId: ToolCallId; error: Error }
  | { status: "cancelled"; callId: ToolCallId; error: Error };

export interface SnapshotCreateRequest {
  cwd: string;
  sessionId: SessionId;
  callId: ToolCallId;
  toolName: string;
  patterns: string[];
  reason: string;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
  assertCurrentAuthorization?: () => Promise<void>;
}

export interface SnapshotRecord {
  id: SnapshotId;
  cwd: string;
  paths: string[];
  createdAt: TimestampMs;
}

export interface SnapshotRevertResult {
  snapshotId: SnapshotId;
  paths: string[];
  restored: string[];
  removed: string[];
}

export interface SnapshotRevertOptions {
  cwd?: string;
  signal?: AbortSignal;
}

export interface SnapshotProvider {
  create(request: SnapshotCreateRequest): Promise<SnapshotRecord | undefined>;
  revert(snapshotId: SnapshotId, options?: SnapshotRevertOptions): Promise<SnapshotRevertResult>;
}

export type SnapshotPolicy = (input: {
  tool: ChiliToolDefinition;
  spec: ToolResourceSpecWithDefaults;
}) => boolean;

export type ToolContextFactory = (tool: ChiliToolDefinition, input: ExecuteToolInput, callId: ToolCallId) => ToolExecutionContext;

export type ToolEventFactory<TType extends RuntimeEvent["type"], TPayload> = (
  type: TType,
  payload: TPayload,
) => Extract<RuntimeEvent, EventEnvelope<TType, TPayload>>;
