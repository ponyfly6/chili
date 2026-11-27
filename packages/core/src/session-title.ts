import { basename } from "node:path";
import type { MessageId, ModelSelection, PartId, SessionId, TurnId } from "@chili/protocol";
import type { ModelRouter } from "./runtime.js";

export const AUTO_TITLE_MAX_CHARS = 36;
export const AUTO_TITLE_PROMPT_MAX_BYTES = 960;
const AUTO_TITLE_TIMEOUT_MS = 12_000;

/** Single-line plain-text fallback matching Desktop's immediate first-line title. */
export function fallbackSessionTitle(prompt: string): string | undefined {
  const line = prompt.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  if (!line) return undefined;
  const plain = line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/u, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/[*_`~]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const text = plain || line;
  const clipped = Array.from(text).slice(0, AUTO_TITLE_MAX_CHARS).join("").trim();
  return clipped || undefined;
}

/** True when a session still holds an automatic/placeholder title rather than a custom name. */
export function isAutoReplaceableTitle(currentTitle: string | undefined, cwd: string, firstPrompt: string): boolean {
  const trimmed = currentTitle?.trim();
  if (!trimmed) return true;
  if (trimmed === "新会话" || trimmed === "Untitled") return true;
  const directoryName = basename(cwd).trim();
  if (directoryName && trimmed === directoryName) return true;
  const rawFirstLine = Array.from(firstPrompt.trim().split(/\r?\n/u)[0]?.trim() ?? "").slice(0, AUTO_TITLE_MAX_CHARS).join("");
  if (rawFirstLine && trimmed === rawFirstLine) return true;
  const fallback = fallbackSessionTitle(firstPrompt);
  if (fallback && trimmed === fallback) return true;
  return false;
}

const TITLE_INSTRUCTIONS = [
  `Generate a concise, single-line task title of at most ${AUTO_TITLE_MAX_CHARS} characters (under 15 Chinese characters or 5 English words where possible).`,
  "Write in the user's language. Preserve code terms, file names, and ticket references exactly.",
  "Do not use quotes, markdown, or trailing punctuation. Do not answer the request.",
  'Return only a JSON object with a single "title" field, e.g. {"title":"..."}.',
].join(" ");

/** Build a bounded prompt for background title generation without splitting UTF-8 characters. */
export function buildSessionTitlePrompt(userMessage: string): string {
  const prefix = `${TITLE_INSTRUCTIONS}\n\nUser prompt:\n`;
  const remainingBytes = Math.max(0, AUTO_TITLE_PROMPT_MAX_BYTES - Buffer.byteLength(prefix));
  let excerpt = "";
  let usedBytes = 0;
  for (const ch of userMessage.trim()) {
    const chBytes = Buffer.byteLength(ch);
    if (usedBytes + chBytes > remainingBytes) break;
    excerpt += ch;
    usedBytes += chBytes;
  }
  return `${prefix}${excerpt}`;
}

/** Parse a structured JSON title response and normalize it within display limits. */
export function parseGeneratedSessionTitle(response: string): string | undefined {
  let text = response.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "").trim();
  }
  if (!text.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.title !== "string") return undefined;
  const normalized = record.title
    .trim()
    .replace(/^["'`“”‘’「」《》]+|["'`“”‘’「」《》]+$/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/[.?!。？！:：]+$/u, "")
    .trim();
  if (!normalized) return undefined;
  return Array.from(normalized).slice(0, AUTO_TITLE_MAX_CHARS).join("").trim() || undefined;
}

export interface GenerateSessionTitleInput {
  model: ModelRouter;
  sessionId: SessionId;
  prompt: string;
  modelSelection?: ModelSelection;
  signal?: AbortSignal;
}

/** Fire-and-forget model call to summarize a first user prompt into a short task title. */
export async function generateSessionTitle(input: GenerateSessionTitleInput): Promise<string | undefined> {
  const promptText = input.prompt.trim();
  if (!promptText || input.signal?.aborted) return undefined;
  const controller = new AbortController();
  const onAbort = () => controller.abort(input.signal?.reason);
  if (input.signal) {
    if (input.signal.aborted) return undefined;
    input.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error("Session title generation timed out")), AUTO_TITLE_TIMEOUT_MS);
  try {
    let output = "";
    for await (const event of input.model.stream({
      sessionId: input.sessionId,
      turnId: `title_${Date.now()}` as TurnId,
      purpose: "title",
      system: [],
      tools: [],
      messages: [
        {
          id: "title_prompt" as MessageId,
          sessionId: input.sessionId,
          role: "user",
          createdAt: Date.now() as never,
          parts: [
            {
              id: "title_prompt_text" as PartId,
              messageId: "title_prompt" as MessageId,
              sessionId: input.sessionId,
              type: "text",
              text: buildSessionTitlePrompt(promptText),
            },
          ],
        },
      ],
      reasoningLevel: "off",
      maxTokens: 128,
      requestTimeoutMs: AUTO_TITLE_TIMEOUT_MS,
      ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      signal: controller.signal,
    })) {
      if (controller.signal.aborted) return undefined;
      if (event.type === "text_delta") output += event.text;
      if (event.type === "error") return undefined;
    }
    return parseGeneratedSessionTitle(output);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
}
