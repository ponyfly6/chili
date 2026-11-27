import { expect, test } from "bun:test";
import {
  canonicalizeCodexApiModel,
  canonicalizeOpenAICodexModel,
  canonicalizeOpenAIModel,
  canonicalizeProviderModel,
  CODEX_API_MODELS,
  CODEX_API_PROVIDER_ID,
  DEEPSEEK_OPENAI_BASE_URL,
  DEEPSEEK_PROVIDER_ID,
  DEEPSEEK_FLASH_MODEL,
  DEEPSEEK_V4_FLASH_MODEL,
  DEEPSEEK_V4_PRO_MODEL,
  findDefaultKnownModel,
  findKnownModel,
  findKnownModelCaseInsensitive,
  isCodexApiModel,
  isOpenAICodexModel,
  KIMI_K3_MODEL,
  KIMI_OPENAI_BASE_URL,
  KIMI_PROVIDER_ID,
  listKnownModels,
  MINIMAX_BASE_URL,
  MINIMAX_M31_FLASH_MODEL,
  MINIMAX_M31_FLASH_PREVIEW_MODEL,
  MINIMAX_PROVIDER_ID,
  OPENAI_CODEX_BASE_URL,
  OPENAI_CODEX_MODELS,
  OPENAI_CODEX_PROVIDER_ID,
  suggestKnownModel,
  XAI_GROK_47_MODEL,
  XAI_OPENAI_BASE_URL,
  XAI_PROVIDER_ID,
  ZAI_ANTHROPIC_BASE_URL,
  ZAI_GLM_53_1M_MODEL,
  ZAI_GLM_53_MODEL,
  ZAI_GLM_53_FLASH_MODEL,
  ZAI_GLM_53_FLASHX_MODEL,
  ZAI_OPENAI_BASE_URL,
  ZAI_PROVIDER_ID,
} from "./index.js";

const FULL_CAPABILITIES = {
  streaming: true,
  reasoning: true,
  toolCalls: true,
  toolCallDeltas: true,
  usage: true,
  responseId: true,
};

test("catalog exposes current DeepSeek Pro and Flash, retaining the legacy Flash alias with their current limits", () => {
  expect(listKnownModels(DEEPSEEK_PROVIDER_ID).map((model) => model.model)).toEqual([
    DEEPSEEK_V4_PRO_MODEL,
    DEEPSEEK_FLASH_MODEL,
    DEEPSEEK_V4_FLASH_MODEL,
  ]);
  expect(findDefaultKnownModel(DEEPSEEK_PROVIDER_ID)).toMatchObject({
    provider: DEEPSEEK_PROVIDER_ID,
    model: DEEPSEEK_V4_PRO_MODEL,
    displayName: "DeepSeek V4 Pro (0813)",
    apiFamily: "openai-responses",
    baseUrl: DEEPSEEK_OPENAI_BASE_URL,
    default: true,
    inputCapabilities: ["text"],
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 393_216,
    reasoningLevels: ["off", "low", "high", "max"],
    capabilities: FULL_CAPABILITIES,
    compatibility: {
      responses: {
        reasoningEffortMap: {
          off: "low",
          minimal: "low",
          low: "low",
          medium: "high",
          high: "high",
          xhigh: "high",
          max: "max",
          ultra: "max",
        },
      },
    },
  });
  expect(findKnownModel(DEEPSEEK_PROVIDER_ID, DEEPSEEK_V4_FLASH_MODEL)).toMatchObject({
    model: DEEPSEEK_V4_FLASH_MODEL,
    displayName: "DeepSeek V4.1 Flash (legacy alias)",
    inputCapabilities: ["text", "image"],
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 393_216,
    reasoningLevels: ["off", "low", "high", "max"],
  });
  expect(findKnownModel(DEEPSEEK_PROVIDER_ID, "deepseek-v3.2")).toBeUndefined();
});

test("catalog exposes Kimi K3 with image input and current token limits", () => {
  expect(listKnownModels(KIMI_PROVIDER_ID).map((model) => model.model)).toEqual([KIMI_K3_MODEL]);
  expect(findDefaultKnownModel(KIMI_PROVIDER_ID)).toMatchObject({
    provider: KIMI_PROVIDER_ID,
    model: KIMI_K3_MODEL,
    displayName: "Kimi K3",
    apiFamily: "openai-responses",
    baseUrl: KIMI_OPENAI_BASE_URL,
    default: true,
    inputCapabilities: ["text", "image"],
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 1_048_576,
    reasoningLevels: ["low", "high", "max"],
    capabilities: FULL_CAPABILITIES,
    compatibility: {
      responses: {
        reasoningEffortMap: {
          off: "low",
          minimal: "low",
          low: "low",
          medium: "high",
          high: "high",
          xhigh: "max",
          max: "max",
          ultra: "max",
        },
      },
    },
  });
  expect(findKnownModel(KIMI_PROVIDER_ID, "kimi-k2.6")).toBeUndefined();
});

test("catalog exposes GLM-5.3 and its Anthropic protocol alias", () => {
  expect(listKnownModels(ZAI_PROVIDER_ID).map((model) => model.model)).toEqual([
    ZAI_GLM_53_MODEL,
    ZAI_GLM_53_FLASH_MODEL,
    ZAI_GLM_53_FLASHX_MODEL,
    ZAI_GLM_53_1M_MODEL,
  ]);
  expect(findDefaultKnownModel(ZAI_PROVIDER_ID)).toMatchObject({
    provider: ZAI_PROVIDER_ID,
    model: ZAI_GLM_53_MODEL,
    displayName: "GLM-5.3",
    apiFamily: "openai-completions",
    baseUrl: ZAI_OPENAI_BASE_URL,
    default: true,
    inputCapabilities: ["text"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 131_072,
    reasoningLevels: ["low", "high", "max"],
    cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
    capabilities: FULL_CAPABILITIES,
    compatibility: {
      chatCompletions: {
        supportsReasoningEffort: true,
        maxTokensField: "max_tokens",
        requiresReasoningContentOnAssistantMessages: true,
        reasoningParameterStyle: "zai-5.3",
        toolCallDeltaMode: "zai-tool-stream",
      },
    },
  });
  expect(findKnownModel(ZAI_PROVIDER_ID, ZAI_GLM_53_1M_MODEL)).toMatchObject({
    provider: ZAI_PROVIDER_ID,
    model: ZAI_GLM_53_1M_MODEL,
    displayName: "GLM-5.3 1M",
    apiFamily: "anthropic-messages",
    baseUrl: ZAI_ANTHROPIC_BASE_URL,
    inputCapabilities: ["text"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 131_072,
    reasoningLevels: [],
    capabilities: FULL_CAPABILITIES,
    compatibility: { messages: { supportsEagerToolInputStreaming: true } },
  });
  expect(findKnownModel(ZAI_PROVIDER_ID, "glm-5.2")).toBeUndefined();
  expect(findKnownModel(ZAI_PROVIDER_ID, "glm-5.2[1m]")).toBeUndefined();
});

test("catalog registers MiniMax M3.1 Flash alongside MiniMax M3.1 Flash Preview as the default", () => {
  expect(listKnownModels(MINIMAX_PROVIDER_ID).map((model) => model.model)).toEqual([
    MINIMAX_M31_FLASH_PREVIEW_MODEL,
    MINIMAX_M31_FLASH_MODEL,
  ]);
  expect(findDefaultKnownModel(MINIMAX_PROVIDER_ID)).toMatchObject({
    provider: MINIMAX_PROVIDER_ID,
    model: MINIMAX_M31_FLASH_PREVIEW_MODEL,
    displayName: "MiniMax M3.1 Flash Preview (M Plan)",
    apiFamily: "openai-responses",
    baseUrl: MINIMAX_BASE_URL,
    default: true,
    inputCapabilities: ["text", "image"],
    contextWindowTokens: 1_000_000,
    reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    capabilities: FULL_CAPABILITIES,
  });
  const flash = findKnownModel(MINIMAX_PROVIDER_ID, MINIMAX_M31_FLASH_MODEL);
  expect(flash).toMatchObject({
    provider: MINIMAX_PROVIDER_ID,
    model: MINIMAX_M31_FLASH_MODEL,
    displayName: "MiniMax M3.1 Flash",
    apiFamily: "openai-responses",
    baseUrl: MINIMAX_BASE_URL,
    inputCapabilities: ["text", "image"],
    contextWindowTokens: 1_000_000,
    reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    capabilities: FULL_CAPABILITIES,
    compatibility: { responses: { sendSessionIdHeader: false } },
  });
  expect(flash?.default).toBeUndefined();
  for (const unlisted of ["MiniMax-M2.7", "MiniMax-M2.7-highspeed", "MiniMax-M3[1m]"]) {
    expect(findKnownModel(MINIMAX_PROVIDER_ID, unlisted)).toBeUndefined();
  }
});

test("catalog defaults to xAI Grok 4.7 with current limits, reasoning, and pricing", () => {
  expect(listKnownModels(XAI_PROVIDER_ID).map((model) => model.model)).toEqual([XAI_GROK_47_MODEL]);
  const grok = findDefaultKnownModel(XAI_PROVIDER_ID);
  expect(grok).toMatchObject({
    provider: XAI_PROVIDER_ID,
    model: XAI_GROK_47_MODEL,
    displayName: "Grok 4.7",
    apiFamily: "openai-responses",
    baseUrl: XAI_OPENAI_BASE_URL,
    default: true,
    inputCapabilities: ["text", "image"],
    contextWindowTokens: 500_000,
    reasoningLevels: ["low", "medium", "high", "xhigh"],
    cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
    capabilities: FULL_CAPABILITIES,
    compatibility: {
      responses: {
        reasoningEffortMap: {
          off: "low",
          minimal: "low",
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
          max: "xhigh",
          ultra: "xhigh",
        },
      },
    },
  });
  expect(grok).not.toHaveProperty("maxOutputTokens");
  expect(findKnownModel(XAI_PROVIDER_ID, "grok-4.1-fast-reasoning")).toBeUndefined();
});

test("catalog lookups deep-clone nested compatibility maps", () => {
  const first = findKnownModel(XAI_PROVIDER_ID, XAI_GROK_47_MODEL);
  const responses = first?.compatibility?.responses;
  expect(responses).toBeDefined();
  if (!responses) throw new Error("Grok descriptor is missing Responses compatibility");
  const reasoningEffortMap = responses.reasoningEffortMap;
  if (!reasoningEffortMap) throw new Error("Grok descriptor is missing its reasoning effort map");
  reasoningEffortMap.high = "mutated";

  const fresh = findKnownModel(XAI_PROVIDER_ID, XAI_GROK_47_MODEL);
  expect(fresh?.compatibility?.responses?.reasoningEffortMap?.high).toBe("high");
});

test("all OpenAI connections expose the same three models, capabilities and reference prices", () => {
  const expectedModels = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna"] as const;
  expect(OPENAI_CODEX_MODELS).toEqual(expectedModels);
  expect(CODEX_API_MODELS).toEqual(expectedModels);
  for (const provider of ["openai", OPENAI_CODEX_PROVIDER_ID, CODEX_API_PROVIDER_ID]) {
    const catalog = listKnownModels(provider);
    expect(catalog.map(({ model }) => model)).toEqual([...expectedModels]);
    expect(catalog.filter((entry) => entry.default).map(({ model }) => model)).toEqual(["gpt-6.2-sol"]);
    expect(findDefaultKnownModel(provider)?.model).toBe("gpt-6.2-sol");
    for (const descriptor of catalog) {
      expect(descriptor).toMatchObject({
        provider, apiFamily: "openai-responses", inputCapabilities: ["text", "image"],
        serviceTiers: ["standard", "fast"], capabilities: FULL_CAPABILITIES,
      });
    }
    expect(catalog[0]).toMatchObject({
      displayName: "GPT-6.2 Sol", contextWindowTokens: 500_000,
      reasoningLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    });
    expect(catalog[1]).toMatchObject({
      displayName: "GPT-6.2 Astra", contextWindowTokens: 272_000,
      reasoningLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    });
    for (const descriptor of [catalog[0], catalog[1]]) {
      expect(descriptor).not.toHaveProperty("maxOutputTokens");
      expect(descriptor).not.toHaveProperty("cost");
    }
    expect(catalog[2]).toMatchObject({
      displayName: "GPT-6 Luna", contextWindowTokens: 1_050_000, maxOutputTokens: 128_000,
      reasoningLevels: ["off", "low", "medium", "high", "xhigh", "max"],
      cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    });
  }
  expect(findDefaultKnownModel(OPENAI_CODEX_PROVIDER_ID)?.baseUrl).toBe(OPENAI_CODEX_BASE_URL);
  expect(findDefaultKnownModel(CODEX_API_PROVIDER_ID)).not.toHaveProperty("baseUrl");
});

test("retired GPT IDs are rejected at all OpenAI provider boundaries", () => {
  for (const id of ["gpt-5.5", "gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol"]) {
    expect(() => canonicalizeOpenAIModel(id)).toThrow("Unsupported OpenAI model");
    expect(isOpenAICodexModel(id)).toBe(false);
    expect(isCodexApiModel(id)).toBe(false);
    expect(() => canonicalizeOpenAICodexModel(id)).toThrow("Unsupported OpenAI Codex model");
    expect(() => canonicalizeCodexApiModel(id)).toThrow("Unsupported Codex API model");
  }
});

test("known models canonicalize case-insensitively and suggest close catalog matches for typos", () => {
  expect(findKnownModelCaseInsensitive(MINIMAX_PROVIDER_ID, "minimax-m3.1-flash")?.model).toBe(MINIMAX_M31_FLASH_MODEL);
  expect(canonicalizeProviderModel(MINIMAX_PROVIDER_ID, "minimax-m3.1-flash")).toBe(MINIMAX_M31_FLASH_MODEL);
  expect(canonicalizeProviderModel(MINIMAX_PROVIDER_ID, "minimax-m3.1-flash-preview")).toBe(MINIMAX_M31_FLASH_PREVIEW_MODEL);
  expect(suggestKnownModel(MINIMAX_PROVIDER_ID, "MiniMax-M3.1-Flsh")?.model).toBe(MINIMAX_M31_FLASH_MODEL);
  expect(suggestKnownModel(DEEPSEEK_PROVIDER_ID, "deepseek-v4-pr")?.model).toBe(DEEPSEEK_V4_PRO_MODEL);
  expect(suggestKnownModel(MINIMAX_PROVIDER_ID, "custom-private-deployment")).toBeUndefined();
});
