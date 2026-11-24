import { normalizePersistedError, type NormalizedPersistedError } from "@chili/protocol";

export class UnknownToolError extends Error {
  constructor(toolName: string) {
    super(`Unknown tool: ${toolName}`);
    this.name = "UnknownToolError";
  }
}

export class ToolValidationError extends Error {
  constructor(toolName: string, message: string) {
    super(`Invalid ${toolName} input: ${message}`);
    this.name = "ToolValidationError";
  }
}

/** A requested resource cannot be used; this is feedback for one tool call. */
export class ToolResourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolResourceError";
  }
}

export class ToolDeniedError extends Error {
  static fromReview(toolName: string, reason = "Execution review rejected this operation."): ToolDeniedError {
    return new ToolDeniedError(toolName,
      `Do not pursue the same outcome through another tool, command, or script. Ask the user if the action is still needed.\n${reason}`);
  }

  constructor(toolName: string, feedback?: string) {
    super(feedback ? `Tool denied: ${toolName}. ${feedback}` : `Tool denied: ${toolName}`);
    this.name = "ToolDeniedError";
  }
}

export function isAbortError(error: unknown): boolean {
  const name = safeErrorProperty(error, "name");
  const message = safeErrorProperty(error, "message");
  return name === "AbortError" || (typeof message === "string" && message.toLowerCase().includes("aborted"));
}

export function toError(error: unknown): NormalizedPersistedError {
  return normalizePersistedError(error);
}

function safeErrorProperty(error: unknown, key: string): unknown {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return undefined;
  try {
    return Reflect.get(error, key);
  } catch {
    return undefined;
  }
}
