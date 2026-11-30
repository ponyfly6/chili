import type { SessionRenderer, RuntimePermissionProfileId, ExecutionIdentity, MessageId, MessageImageContent, ModelSelection, ModelUsage, ReasoningLevel, ServiceTier, SessionId, TurnId } from "@chili/protocol";
import type { ToolAccessPolicy } from "@chili/tools";
import type { ContextUsage } from "./context/index.js";
import type { PromptDebugManifest } from "./prompt/index.js";

export interface CreateSessionInput {
  renderer?: SessionRenderer;
  permissionProfile?: RuntimePermissionProfileId;
  sessionId?: SessionId;
  cwd: string;
  identity?: ExecutionIdentity;
}

export interface AppendUserMessageInput {
  sessionId: SessionId;
  turnId?: TurnId;
  text: string;
  displayText?: string;
  images?: readonly MessageImageContent[];
}

/** Reuse this object only across the model turns of one prompt execution. */
export interface PromptExecutionScope {
  readonly sessionId: SessionId;
}

export interface RunTurnInput {
  sessionId: SessionId;
  promptExecution?: PromptExecutionScope;
  turnId?: TurnId;
  cwd: string;
  system?: string[];
  developer?: string[];
  contextualUser?: string[];
  promptDebug?: PromptDebugManifest;
  toolPolicy?: ToolAccessPolicy;
  toolMode?: "auto" | "disabled";
  suppressExternalImageTools?: boolean;
  preferExternalImageTools?: boolean;
  modelSelection?: ModelSelection;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: ServiceTier;
  signal?: AbortSignal;
  /** Drain durable supplements after compaction, before building the task request. */
  beforeModelRequest?: (turnId: TurnId) => boolean;
  /** A task request containing the drained messages is now prepared. */
  onModelRequestPrepared?: () => void;
}

export type RunTurnResult =
  | {
      status: "completed";
      turnId: TurnId;
      assistantMessageId: MessageId;
      contextUsage?: ContextUsage;
      usage?: ModelUsage;
      finishReason?: string;
    }
  | {
      status: "failed" | "cancelled";
      turnId: TurnId;
      assistantMessageId?: MessageId;
      contextUsage?: ContextUsage;
      usage?: ModelUsage;
      error: Error;
    };

export interface AgentRunner {
  createSession(input: CreateSessionInput): Promise<SessionId>;
  appendUserMessage(input: AppendUserMessageInput): Promise<MessageId>;
  runTurn(input: RunTurnInput): Promise<RunTurnResult>;
}
