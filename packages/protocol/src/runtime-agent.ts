import type { SessionId } from "./ids.js";
import type { RuntimeSessionInput } from "./session-input.js";

/** An Agent is a persistent session; lists include the root and its children. */
export interface RuntimeAgentRecord {
  agentId: string;
  name: string;
  path: string;
  parentAgentId?: string;
  state: "idle" | "running" | "paused";
  /** When the Agent was created. Set for trusted root reads, never in model-facing tool output. */
  createdAt?: number;
  progress?: RuntimeAgentProgress;
}

export interface RuntimeAgentSubmission {
  agentId: string;
  inputId: string;
}

export interface RuntimeAgentWaitResult {
  input: RuntimeSessionInput;
  result?: unknown;
  /** Plain text of the final assistant reply when settled and available. */
  resultText?: string;
  timedOut: boolean;
}

/** Extract the final assistant reply text from an agent_wait `result` message without truncating it. */
export function extractAgentResultText(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const parts = (result as { parts?: unknown }).parts;
  if (!Array.isArray(parts)) return undefined;
  const visible = (includeCommentary: boolean) => parts.flatMap((part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return [];
    const item = part as { type?: unknown; text?: unknown; phase?: unknown; synthetic?: unknown };
    if (item.type !== "text" || typeof item.text !== "string" || item.synthetic === true) return [];
    if (!includeCommentary && item.phase === "commentary") return [];
    return [item.text];
  }).join("\n").trim().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
  const text = visible(false) || visible(true);
  return text || undefined;
}

export interface RuntimeAgentControlRequest {
  /** The persisted root session acting as caller. */
  sessionId: SessionId;
  signal?: AbortSignal;
}

/** Work outcome is separate from the persistent Agent session's lifecycle. */
export interface RuntimeAgentProgress {
  state: "running" | "queued" | "waiting" | "paused" | "completed" | "attention" | "failed" | "stopped";
  task?: string;
  detail?: string;
  action?: string;
  subject?: string;
  startedAt?: number;
  updatedAt?: number;
}

export function parseRuntimeAgentProgress(value: unknown): RuntimeAgentProgress {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid Agent progress");
  const row = value as Record<string, unknown>;
  if (!["running", "queued", "waiting", "paused", "completed", "attention", "failed", "stopped"].includes(String(row.state))) throw new TypeError("Invalid Agent work state");
  const result: RuntimeAgentProgress = { state: row.state as RuntimeAgentProgress["state"] };
  for (const key of ["task", "detail", "action", "subject"] as const) if (row[key] !== undefined) {
    if (typeof row[key] !== "string" || row[key].length > 2000) throw new TypeError(`Invalid Agent ${key}`);
    result[key] = row[key];
  }
  for (const key of ["startedAt", "updatedAt"] as const) if (row[key] !== undefined) {
    if (typeof row[key] !== "number" || !Number.isFinite(row[key]) || row[key] < 0) throw new TypeError(`Invalid Agent ${key}`);
    result[key] = row[key];
  }
  return result;
}
