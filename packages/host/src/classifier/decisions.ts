import type { ClassifierCredential } from "./credentials.js";
import { bounded, systemClock, type ClassifierClock } from "./deadline.js";
import type { PreparedEvidence } from "./evidence.js";
import { RULE_VERSION, validProbability, type ClassifierMetadata, type ScoreBinding } from "./policy.js";

const endpoint = "https://api.openai.com/v1/decisions";
const model = "gpt-6-luna";
const question = "eligible_low_risk";
type Usage = Pick<ClassifierMetadata, "inputTokens" | "cachedTokens" | "cacheWriteTokens"> & { costUsd: number | "unknown" };
export type Classification = Usage & (
  | { result: "score"; probability: number; binding: ScoreBinding }
  | { result: "review"; outcome: "review" | "error" | "timeout" | "skipped";
    category?: "http" | "invalid_response" | "transport" | "refusal"; status?: number;
    skipReason?: NonNullable<ClassifierMetadata["skipReason"]> }
);

/** The API may report a dated snapshot of the requested model (for example `gpt-6-luna-2026-10-06`). */
function servedByLuna(value: unknown): boolean {
  return typeof value === "string" && (value === model || value.startsWith(`${model}-`));
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function readUsage(value: unknown): Usage {
  const usage = object(value);
  const inputTokens = usage.input_tokens;
  const details = object(usage.input_tokens_details);
  const cachedTokens = details.cached_tokens ?? usage.cached_tokens ?? 0;
  const writes = details.cache_write_tokens ?? usage.cache_write_tokens;
  if (!count(inputTokens) || !count(cachedTokens) || (writes !== undefined && !count(writes)) ||
      cachedTokens + (writes ?? 0) > inputTokens) return { costUsd: "unknown" };
  // A newly written token was a cache miss and is already included in total input.
  return { inputTokens, cachedTokens, ...(writes === undefined ? {} : { cacheWriteTokens: writes }),
    costUsd: (inputTokens - cachedTokens) * 0.10 / 1_000_000 };
}

async function readBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) {
        void reader.cancel().catch(() => {});
        return;
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { reader.releaseLock(); }
}

export async function classifyDecision(options: {
  credential: ClassifierCredential | undefined;
  evidence: PreparedEvidence;
  binding: ScoreBinding;
  signal: AbortSignal;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  clock?: ClassifierClock;
}): Promise<Classification> {
  const { credential, evidence } = options;
  const fallback = { result: "review", costUsd: "unknown" } as const;
  if (!credential) return { ...fallback, outcome: "skipped", skipReason: "no_key" };
  if (!evidence.ready) return { ...fallback, outcome: "skipped", skipReason: evidence.skipReason };
  const binding = Object.freeze({ ...options.binding });
  if (binding.ruleVersion !== RULE_VERSION) return { ...fallback, outcome: "skipped", skipReason: "stale" };
  const attempt = await bounded(async (signal): Promise<Classification> => {
    const body = JSON.stringify({ model, prompt_cache_key: evidence.promptCacheKey, input: evidence.input,
      questions: [{ type: "predicate", name: question,
        instructions: "任务证据是否明确支持这个精确动作，且其真实权限和数据流属于低风险？" }] });
    if (credential.appearsIn(body) || credential.appearsIn(JSON.stringify(binding))) {
      return { ...fallback, outcome: "skipped", skipReason: "incomplete_evidence" };
    }
    const response = await (options.fetch ?? fetch)(endpoint, { method: "POST", body, redirect: "manual", signal,
      headers: { Authorization: credential.authorization(), "Content-Type": "application/json" } });
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {});
      return { ...fallback, outcome: "error", category: "http", status: response.status };
    }
    let data: Record<string, unknown>;
    try { data = object(await readBody(response)); }
    catch { return { ...fallback, outcome: "error", category: "invalid_response" }; }
    const usage = readUsage(data.usage);
    const answers = data.answers;
    const answer = object(Array.isArray(answers) && answers[0]);
    if (data.type === "refusal" || data.refusal != null || answer.refusal != null || answer.type === "refusal") {
      return { result: "review", outcome: "review", category: "refusal", ...usage };
    }
    if (data.error != null || !servedByLuna(data.model) || !Array.isArray(answers) || answers.length !== 1 ||
        answer.type !== "predicate" || answer.name !== question || !validProbability(answer.probability)) {
      return { result: "review", outcome: "error", category: "invalid_response", ...usage };
    }
    return { result: "score", probability: answer.probability, binding, ...usage };
  }, options.signal, options.clock ?? systemClock);
  if ("value" in attempt) return attempt.value;
  if (attempt.failure === "timeout") return { ...fallback, outcome: "timeout" };
  if (attempt.failure === "cancelled") return { ...fallback, outcome: "skipped", skipReason: "cancelled" };
  return { ...fallback, outcome: "error", category: "transport" };
}
