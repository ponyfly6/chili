import type { ModelCost, ModelDescriptor } from "../../types.js";

export const OPENAI_PROVIDER_ID = "openai";
export const OPENAI_BASE_URL = "https://api.openai.com/v1";
export const OPENAI_DEFAULT_MODEL = "gpt-6.1-sol";

export const OPENAI_CODEX_PROVIDER_ID = "openai-codex";
export const OPENAI_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
export const OPENAI_CODEX_DEFAULT_MODEL = "gpt-6.1-sol";
export const OPENAI_CODEX_MODELS = [
  OPENAI_CODEX_DEFAULT_MODEL,
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6-astra",
  "gpt-6-luna",
  "gpt-6-sol",
] as const;
export type OpenAICodexModel = (typeof OPENAI_CODEX_MODELS)[number];
export const CODEX_API_PROVIDER_ID = "codex-api";
export const CODEX_API_DEFAULT_MODEL = OPENAI_CODEX_DEFAULT_MODEL;
export const CODEX_API_MODELS = [...OPENAI_CODEX_MODELS] as const;
export type CodexApiModel = (typeof CODEX_API_MODELS)[number];

export function isOpenAICodexModel(model: string): model is OpenAICodexModel {
  return (OPENAI_CODEX_MODELS as readonly string[]).includes(model);
}

export function assertOpenAICodexModel(model: string): asserts model is OpenAICodexModel {
  if (isOpenAICodexModel(model)) return;
  throw new Error(`Unsupported OpenAI Codex model "${model}". Supported models: ${OPENAI_CODEX_MODELS.join(", ")}`);
}

export function isCodexApiModel(model: string): model is CodexApiModel {
  return (CODEX_API_MODELS as readonly string[]).includes(model);
}

export function assertCodexApiModel(model: string): asserts model is CodexApiModel {
  if (isCodexApiModel(model)) return;
  throw new Error(`Unsupported Codex API model "${model}". Supported models: ${CODEX_API_MODELS.join(", ")}`);
}

/** Validates a ChatGPT model at the provider boundary; retired IDs such as the GPT-5 series are rejected. */
export function canonicalizeOpenAICodexModel(model: string): OpenAICodexModel {
  assertOpenAICodexModel(model);
  return model;
}

export function canonicalizeCodexApiModel(model: string): CodexApiModel {
  assertCodexApiModel(model);
  return model;
}

export const OPENAI_MODELS = [...OPENAI_CODEX_MODELS] as const;
export type OpenAIModel = (typeof OPENAI_MODELS)[number];

export function canonicalizeOpenAIModel(model: string): OpenAIModel {
  if (isOpenAICodexModel(model)) return model;
  throw new Error(`Unsupported OpenAI model "${model}". Supported models: ${OPENAI_MODELS.join(", ")}`);
}

const OPENAI_CODEX_MODEL_COSTS: Partial<Record<OpenAICodexModel, ModelCost>> = {
  "gpt-6.1-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gpt-6-astra": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "gpt-6-sol": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
};

export const OPENAI_MODEL_DESCRIPTORS = [
  ...OPENAI_MODELS.map((model) => codexModelDescriptor(OPENAI_PROVIDER_ID, model, OPENAI_BASE_URL)),
  ...OPENAI_CODEX_MODELS.map((model) => codexModelDescriptor(OPENAI_CODEX_PROVIDER_ID, model, OPENAI_CODEX_BASE_URL)),
  ...CODEX_API_MODELS.map((model) => codexModelDescriptor(CODEX_API_PROVIDER_ID, model)),
] satisfies readonly ModelDescriptor[];

function openAICodexDisplayName(model: string): string {
  const match = /^gpt-(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(model);
  if (!match) return model;
  const suffix = match[2]
    ?.split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  return suffix ? `GPT-${match[1]} ${suffix}` : `GPT-${match[1]}`;
}

function codexModelDescriptor(
  provider: typeof OPENAI_CODEX_PROVIDER_ID | typeof CODEX_API_PROVIDER_ID | typeof OPENAI_PROVIDER_ID,
  model: (typeof OPENAI_CODEX_MODELS)[number],
  baseUrl?: string,
): ModelDescriptor {
  const isGpt62 = model === "gpt-6.2-sol" || model === "gpt-6.2-astra";
  const cost = OPENAI_CODEX_MODEL_COSTS[model];
  const reasoningLevels = isGpt62 || model === "gpt-6.1-sol" || model === "gpt-6-astra"
    ? ["low", "medium", "high", "xhigh", "max", "ultra"] as const
    : model.endsWith("-luna")
      ? ["off", "low", "medium", "high", "xhigh", "max"] as const
      : ["off", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
  return {
    provider,
    model,
    displayName: openAICodexDisplayName(model),
    apiFamily: "openai-responses",
    ...(baseUrl ? { baseUrl } : {}),
    default: model === OPENAI_CODEX_DEFAULT_MODEL,
    inputCapabilities: ["text", "image"],
    contextWindowTokens: model === "gpt-6.2-sol" ? 500_000 : model === "gpt-6.2-astra" ? 272_000 : 1_050_000,
    ...(!isGpt62 ? { maxOutputTokens: 128_000 } : {}),
    reasoningLevels,
    serviceTiers: ["standard", "fast"],
    ...(cost ? { cost } : {}),
    capabilities: {
      streaming: true,
      reasoning: true,
      toolCalls: true,
      toolCallDeltas: true,
      usage: true,
      responseId: true,
    },
  };
}
