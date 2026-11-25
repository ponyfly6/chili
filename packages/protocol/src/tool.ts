import type { ArtifactId, MessageId, SessionId, ToolCallId, TurnId } from "./ids.js";

export type ToolRisk = "read" | "write" | "execute" | "network" | "dangerous";

export type ToolCallStatus =
  | "pending"
  | "validating"
  | "waiting_for_approval"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export const TOOL_ERROR_SUMMARY_CHARS = 320;

export function toolErrorSummary(message: string): string {
  return message.slice(0, TOOL_ERROR_SUMMARY_CHARS).replace(/[\uD800-\uDBFF]$/u, "");
}

export type ToolOutputStream = "stdout" | "stderr";

export interface ToolDefinition<Input = unknown, Output extends ToolResult = ToolResult> {
  name: string;
  description: string;
  risk: ToolRisk;
  inputSchema: unknown;
  execute(input: Input, context: ToolExecutionContext): Promise<Output>;
}

/** The provider-visible JSON contract, captured after context budgeting. */
export type ModelToolDefinition = Pick<ToolDefinition, "name" | "description" | "inputSchema">;

export type ToolDeclaration =
  | { kind: "baseline"; summaryMessageId: MessageId | null; tools: ModelToolDefinition[] }
  | { kind: "update"; afterMessageId: MessageId | null; tools: ModelToolDefinition[]; removed?: string[] };

/** Positions in the selected history, before provider-specific message transforms. */
export interface ModelToolDeclarations {
  baseline: ModelToolDefinition[];
  additions: Array<{ messageIndex: number; tools: ModelToolDefinition[] }>;
}

export interface ToolExecutionContext {
  sessionId: SessionId;
  turnId: TurnId;
  callId: ToolCallId;
  signal: AbortSignal;
  cwd: string;
  metadata(update: ToolMetadataUpdate): Promise<void>;
  streamOutput(update: ToolOutputUpdate): Promise<void>;
}

export interface ToolMetadataUpdate {
  title?: string;
  status?: ToolCallStatus;
  metadata?: Record<string, unknown>;
}

export interface ToolOutputUpdate {
  stream: ToolOutputStream;
  delta: string;
  bytes?: number;
  truncated?: boolean;
}

export interface ToolResult {
  title: string;
  output: string;
  /** Program data. JSON-only, bounded by the executor and never model-truncated. */
  structuredData?: unknown;
  content?: ToolResultContent[];
  metadata?: Record<string, unknown>;
  artifactIds?: ArtifactId[];
}

export type ToolResultContent = ToolResultTextContent | ToolResultImageContent;

export interface ToolResultTextContent {
  type: "text";
  text: string;
}

export interface ToolResultImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

/** Historical manual-approval scope retained for stored event compatibility. */
export type ApprovalScope = "once" | "session" | "persistent";

/**
 * Human approval buttons (design §6.1). `deny_with_feedback` ends the root
 * turn and carries the user's explanation; `allow_always` is MCP-only.
 */
export type ApprovalDecisionAction = "allow_once" | "allow_session" | "allow_always" | "deny" | "deny_with_feedback";

export interface ApprovalDecision {
  action: ApprovalDecisionAction;
  feedback?: string;
}
