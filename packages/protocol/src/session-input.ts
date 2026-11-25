import type { RuntimeInputNotice } from "./runtime-notice.js";
import { normalizeAgentPath, type AgentPath } from "./agent-path.js";
import type { MessageId, SessionId, TurnId } from "./ids.js";

export type RuntimeInputMode = "start" | "queue" | "steer" | "followup";
export type RuntimeInputOutcome = "completed" | "failed" | "cancelled" | "interrupted";

/** A receipt is an acknowledgement of committed input, not of execution. */
export interface RuntimeSessionInput {
  inputId: string;
  submissionId: string;
  sessionId: SessionId;
  mode: RuntimeInputMode;
  state: "pending" | "claimed" | "settled";
  revision: number;
  sequence: number;
  text: string;
  acceptedAt: number;
  updatedAt: number;
  /** Included in a prepared task request; acceptance alone does not imply reading. */
  readAt?: number;
  /** Supplement delivered within this original input's execution. */
  parentInputId?: string;
  executionRef?: string;
  messageId?: MessageId;
  /** Final assistant response for this input, which may be in a later turn. */
  resultMessageId?: MessageId;
  turnId?: TurnId;
  outcome?: RuntimeInputOutcome;
  error?: string;
  /** The collaborating agent that sent this input; absent for people and remote clients. */
  senderAgentPath?: AgentPath;
  notice?: RuntimeInputNotice;
}

export interface RuntimeInputQueue {
  sessionId: SessionId;
  paused: boolean;
  revision: number;
  pendingCount: number;
  interruptedCount: number;
  executionRef?: string;
  /** Pending/claimed inputs and the most recent interrupted input. */
  items: RuntimeSessionInput[];
}

export interface RuntimeInputAccepted {
  status: "accepted";
  sessionId: SessionId;
  input: RuntimeSessionInput;
  queue: RuntimeInputQueue;
}

const AGENT_INPUT_PREFIX = /^\[Agent (\/[a-z0-9_/-]*)\] /u;

/**
 * Identify the sending agent of a stored input. Only the runtime's agent
 * channel writes `agent:` sources, so a person typing the same prefix is
 * never mistaken for an agent.
 */
export function agentInputSender(source: string, text: string): AgentPath | undefined {
  if (!source.startsWith("agent:")) return undefined;
  const match = AGENT_INPUT_PREFIX.exec(text);
  if (!match) return undefined;
  try {
    const path = normalizeAgentPath(match[1]!);
    return path === match[1] ? path : undefined;
  } catch {
    return undefined;
  }
}

/** The agent's own words, without the attribution prefix added for transcripts. */
export function agentInputBody(text: string, sender: AgentPath): string {
  const prefix = `[Agent ${sender}] `;
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}
