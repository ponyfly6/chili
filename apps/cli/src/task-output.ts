import type { SubmitPromptResult } from "@chili/core";
import { normalizePersistedError, type ChiliEvent, type SessionId } from "@chili/protocol";
import { isOutputLimitFinishReason } from "./runner.js";

/** One-shot process outcomes; interactive turns do not set process.exitCode. */
export function cliTaskExitCode(result: SubmitPromptResult): number {
  if (result.status === "cancelled") return 130;
  if (isTruncatedTaskResult(result)) return 3;
  if (result.status === "failed") return 1;
  if (result.status === "max_turns") return 2;
  return 0;
}

function isTruncatedTaskResult(result: SubmitPromptResult): boolean {
  return (result.status === "completed" && isOutputLimitFinishReason(result.finishReason))
    || (result.status === "failed" && result.error?.name === "ModelOutputLimitError");
}

const MAX_RESULT_TEXT_CHARS = 1_000_000;
const MAX_RESULT_PARTS = 1_024;

/** JSONL progress is a small subset of public events, followed by one result. */
export class CliTaskOutput {
  private sessionId: SessionId | undefined;
  private messageId: string | undefined;
  private readonly textParts = new Map<string, { text: string; ordinal: number }>();
  private hasFinalAnswer = false;
  private textChars = 0;
  private outputTruncated = false;
  private result: SubmitPromptResult | undefined;
  private error: Error | undefined;
  private cancellation: { signal: string; exitCode: number } | undefined;
  private exitCode: number | undefined;

  constructor(private readonly write: (value: unknown) => void = (value) => console.log(JSON.stringify(value))) {}

  setSession(sessionId: SessionId): void { this.sessionId = sessionId; }

  event(event: ChiliEvent): void {
    if (this.exitCode !== undefined || !this.sessionId || event.sessionId !== this.sessionId) return;
    // Keep only the current root assistant message, never prompts, reasoning,
    // child answers, provider identities, or duplicate tool result content.
    if (!this.result && event.type === "message.created" && event.payload.role === "assistant") {
      this.messageId = event.payload.messageId;
      this.textParts.clear();
      this.textChars = 0;
      this.outputTruncated = false;
      this.hasFinalAnswer = false;
    }
    if (!this.result && (event.type === "message.part_added" || event.type === "message.part_committed"
      || event.type === "message.part_stream_snapshot") && event.payload.messageId === this.messageId
      && event.payload.part.type === "text") {
      const part = event.payload.part;
      if (part.phase === "final_answer" && !this.hasFinalAnswer) {
        this.hasFinalAnswer = true;
        this.textParts.clear();
        this.textChars = 0;
        this.outputTruncated = false;
      }
      if (this.hasFinalAnswer && part.phase !== "final_answer") return;
      if (this.textParts.size >= MAX_RESULT_PARTS && !this.textParts.has(part.id)) {
        this.outputTruncated = true;
        return;
      }
      const previous = this.textParts.get(part.id)?.text.length ?? 0;
      const remaining = MAX_RESULT_TEXT_CHARS - this.textChars + previous;
      const text = part.text.slice(0, remaining);
      this.textParts.set(part.id, { text, ordinal: part.ordinal ?? this.textParts.get(part.id)?.ordinal ?? this.textParts.size });
      this.textChars += text.length - previous;
      this.outputTruncated ||= text.length !== part.text.length;
    }
    if (event.type === "turn.started" || event.type === "turn.completed"
      || event.type === "turn.retry_scheduled" || event.type === "turn.guard_triggered"
      || event.type.startsWith("turn.compaction_")) {
      this.write({ type: "event", event });
    } else if (event.type === "tool.call_updated") {
      const { input: _input, metadata: _metadata, providerCallId: _providerCallId, ...payload } = event.payload;
      this.write({ type: "event", event: { ...event, payload } });
    } else if (event.type === "tool.call_finished") {
      const { output: _output, errorDetails: _details, providerCallId: _providerCallId, ...payload } = event.payload;
      this.write({ type: "event", event: { ...event, payload } });
    }
  }

  complete(result: SubmitPromptResult): void { this.result = result; }
  fail(error: unknown): void { this.error = normalizePersistedError(error); }
  cancel(signal: string, exitCode: number): void { this.cancellation = { signal, exitCode }; }

  /** Called after host shutdown, so a cleanup failure cannot follow a success result. */
  finish(): number {
    if (this.exitCode !== undefined) return this.exitCode;
    const result = this.result;
    const error = this.error ?? (result && result.status !== "completed" ? result.error : undefined);
    const status = this.cancellation ? "cancelled" : this.error ? "failed"
      : result && ((result.status === "completed" && this.outputTruncated) || isTruncatedTaskResult(result))
        ? "truncated" : result?.status ?? "failed";
    const exitCode = this.cancellation?.exitCode ?? (this.error || !result ? 1
      : status === "truncated" ? 3 : cliTaskExitCode(result));
    this.exitCode = exitCode;
    const normalizedError = error ? normalizePersistedError(error) : undefined;
    this.write({
      type: "result",
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      status,
      exitCode,
      text: [...this.textParts.values()].sort((a, b) => a.ordinal - b.ordinal).map((part) => part.text).join("\n"),
      turnCount: result?.turns.length ?? 0,
      ...(result?.finishReason ? { finishReason: result.finishReason } : {}),
      ...(this.outputTruncated ? { outputTruncated: true } : {}),
      ...(this.cancellation ? { signal: this.cancellation.signal } : {}),
      ...(normalizedError ? { error: { name: normalizedError.name, message: normalizedError.message } } : {}),
    });
    return exitCode;
  }
}
