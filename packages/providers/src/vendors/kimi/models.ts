import type { ModelDescriptor } from "../../types.js";

export const KIMI_PROVIDER_ID = "kimi";
export const KIMI_K3_MODEL = "kimi-k3";
export const KIMI_OPENAI_BASE_URL = "https://api.moonshot.cn/v1";

export const KIMI_MODELS = [
  {
    provider: KIMI_PROVIDER_ID,
    model: KIMI_K3_MODEL,
    displayName: "Kimi K3",
    apiFamily: "openai-responses",
    baseUrl: KIMI_OPENAI_BASE_URL,
    default: true,
    inputCapabilities: ["text", "image"],
    contextWindowTokens: 1048576,
    maxOutputTokens: 1048576,
    cost: { input: 20, output: 100, cacheRead: 2, cacheWrite: 20, currency: "CNY", notes: "Moonshot CN; cache write uses the default 5m TTL. 1h TTL costs CNY 40/MTok." },
    reasoningLevels: ["low", "high", "max"],
    capabilities: {
      streaming: true,
      reasoning: true,
      toolCalls: true,
      toolCallDeltas: true,
      usage: true,
      responseId: true,
    },
    compatibility: {
      responses: {
        sendSessionIdHeader: false,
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
  },
] satisfies readonly ModelDescriptor[];
