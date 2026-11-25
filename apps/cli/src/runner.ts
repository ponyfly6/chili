import { preparePromptCommandSubmission } from "@chili/commands";
import type { SubmitPromptInput, SubmitPromptResult } from "@chili/core";
import type { ModelSelection, ReasoningLevel, ServiceTier, SessionId } from "@chili/protocol";
import type { CliHarness } from "./harness.js";

export interface RunPromptOptions {
  harness: CliHarness;
  sessionId: SessionId;
  prompt: string;
  displayText?: string;
  toolPolicy?: SubmitPromptInput["toolPolicy"];
  maxTurns: number;
  modelSelection?: ModelSelection;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: ServiceTier;
  signal?: AbortSignal;
  /** JSON tasks publish their own final record instead of terminal diagnostics. */
  quiet?: boolean;
}

export type RunSessionPromptOptions = Omit<
  RunPromptOptions,
  "modelSelection" | "reasoningLevel" | "serviceTier"
>;

/**
 * Submit through the Runtime's persisted model state. Harness defaults seed that
 * state at construction time; repeating them here would turn defaults into
 * per-turn overrides and bypass capability normalization for the selected model.
 */
export function runSessionPrompt(options: RunSessionPromptOptions): Promise<SubmitPromptResult> {
  return runPrompt(options);
}

export interface RunSessionCommandOptions extends Omit<RunSessionPromptOptions, "prompt" | "displayText" | "toolPolicy"> {
  commandId: string;
  args?: string;
}

export async function runSessionCommand(options: RunSessionCommandOptions): Promise<void> {
  options.signal?.throwIfAborted();
  await options.harness.service.assertSessionTurnAllowed(options.sessionId);
  const session = (await options.harness.store.sessions()).find((candidate) => candidate.id === options.sessionId);
  if (!session) throw new Error(`Session not found: ${options.sessionId}`);
  const prepared = await preparePromptCommandSubmission(options.harness.commands, {
    commandId: options.commandId,
    sessionId: options.sessionId,
    ...(options.args !== undefined ? { args: options.args } : {}),
    cwd: session.cwd,
  });
  options.signal?.throwIfAborted();
  await runSessionPrompt({
    harness: options.harness,
    sessionId: options.sessionId,
    prompt: prepared.text,
    displayText: prepared.displayText,
    ...(prepared.toolPolicy ? { toolPolicy: prepared.toolPolicy } : {}),
    maxTurns: options.maxTurns,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.quiet ? { quiet: true } : {}),
  });
}

export async function runPrompt(options: RunPromptOptions): Promise<SubmitPromptResult> {
  const input: SubmitPromptInput = {
    sessionId: options.sessionId,
    text: options.prompt,
    maxTurns: options.maxTurns,
  };
  if (options.displayText !== undefined) input.displayText = options.displayText;
  if (options.toolPolicy !== undefined) input.toolPolicy = options.toolPolicy;
  if (options.modelSelection) Object.assign(input, { modelSelection: options.modelSelection });
  if (options.reasoningLevel !== undefined) Object.assign(input, { reasoningLevel: options.reasoningLevel });
  if (options.serviceTier !== undefined) Object.assign(input, { serviceTier: options.serviceTier });
  const result = await options.harness.service.submitPrompt(
    options.signal ? { ...input, signal: options.signal } : input,
  );

  if (options.quiet) return result;
  console.log("");
  if (result.status === "failed" || result.status === "cancelled") {
    console.error(`[turn:${result.status}] ${result.error?.message ?? "unknown error"}`);
    return result;
  }

  if (result.status === "max_turns") {
    console.error("[warning] stopped after max continuation turns");
    return result;
  }

  if (isOutputLimitFinishReason(result.finishReason)) {
    console.error(`[warning] model stopped at ${result.finishReason}; response may be truncated`);
  }
  return result;
}

export function isOutputLimitFinishReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const normalized = reason.toLowerCase();
  return normalized === "length" || normalized === "max_tokens" || normalized === "max_output_tokens";
}
