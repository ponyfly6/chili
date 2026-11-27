import type { ModelDescriptor } from "../../types.js";

export const MINIMAX_PROVIDER_ID = "minimax";
export const MINIMAX_M31_FLASH_MODEL = "MiniMax-M3.1-Flash";
export const MINIMAX_M31_FLASH_PREVIEW_MODEL = "MiniMax-M3.1-Flash-Preview";
export const MINIMAX_BASE_URL = "https://api.minimax.cn/v1";

function miniMaxM31FlashDescriptor(model: string, displayName: string, isDefault = false): ModelDescriptor {
  return {
    provider: MINIMAX_PROVIDER_ID,
    model,
    displayName,
    apiFamily: "openai-responses",
    baseUrl: MINIMAX_BASE_URL,
    ...(isDefault ? { default: true } : {}),
    inputCapabilities: ["text", "image"],
    contextWindowTokens: 1000000,
    reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    capabilities: { streaming: true, reasoning: true, toolCalls: true, toolCallDeltas: true, usage: true, responseId: true },
    compatibility: {
      responses: { sendSessionIdHeader: false },
    },
  };
}

export const MINIMAX_MODELS = [
  miniMaxM31FlashDescriptor(MINIMAX_M31_FLASH_PREVIEW_MODEL, "MiniMax M3.1 Flash Preview (M Plan)", true),
  miniMaxM31FlashDescriptor(MINIMAX_M31_FLASH_MODEL, "MiniMax M3.1 Flash"),
] satisfies readonly ModelDescriptor[];
