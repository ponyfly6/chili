import type { ModelDescriptor } from "../../types.js";

export const MINIMAX_PROVIDER_ID = "minimax";
export const MINIMAX_M31_FLASH_PREVIEW_MODEL = "MiniMax-M3.1-Flash-Preview";
export const MINIMAX_BASE_URL = "https://api.minimax.cn/v1";

export const MINIMAX_MODELS = [
  {
    provider: MINIMAX_PROVIDER_ID,
    model: MINIMAX_M31_FLASH_PREVIEW_MODEL,
    displayName: "MiniMax M3.1 Flash Preview (M Plan)",
    apiFamily: "openai-responses",
    baseUrl: MINIMAX_BASE_URL,
    default: true,
    inputCapabilities: ["text", "image"],
    contextWindowTokens: 1000000,
    reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    capabilities: { streaming: true, reasoning: true, toolCalls: true, toolCallDeltas: true, usage: true, responseId: true },
    compatibility: {
      responses: { sendSessionIdHeader: false },
    },
  },
] satisfies readonly ModelDescriptor[];
