import type { CustomProviderDefinition, CustomProviderModel } from "@chili/protocol";
import type { FileAuthStorage } from "./auth/storage.js";
import { customProviderConfigPath, withCustomProviders } from "./custom-providers.js";
import type { ProviderModelOptions } from "./provider-registry.js";
import { createApiKeyResponsesModel } from "./protocols/api-key-responses.js";
import { OpenAICompletionsModel } from "./protocols/chat-completions.js";
import { AnthropicCompatibleModel } from "./protocols/messages.js";
import { instructionText, preserveResponsesId, toResponsesInput, toResponsesTools } from "./protocols/responses.js";
import { prependContextualUserMessage, transformModelMessages } from "./protocols/transform-messages.js";
import type { ChiliModel } from "./types.js";

type CustomModelOptions = Pick<ProviderModelOptions, "fetch" | "maxTokens" | "temperature" | "reasoningEffort">;

export function createCustomProviderModel(
  providerId: string, modelId: string, storage: FileAuthStorage, options: CustomModelOptions, configPath = customProviderConfigPath(),
): Promise<ChiliModel> {
  return withCustomProviders(configPath, async (definitions) => {
    const definition = definitions.find((p) => p.id === providerId);
    const model = definition?.models.find((m) => m.id === modelId);
    if (!definition || !model) throw new Error(`Unknown model for custom provider ${providerId}`);
    const credential = await storage.get(providerId);
    if (credential?.type !== "api_key") throw new Error(`Custom provider ${providerId} requires an API key`);
    return customProtocolModel(definition, model, credential.key, options);
  });
}

function customProtocolModel(
  definition: CustomProviderDefinition, model: CustomProviderModel, apiKey: string, options: CustomModelOptions,
): ChiliModel {
  const endpoint = new URL(definition.baseUrl);
  const { reasoningEffort, ...shared } = options;
  const common = {
    ...shared, provider: definition.id, model: model.id, apiKey, baseUrl: definition.baseUrl,
    inputCapabilities: model.inputCapabilities ?? ["text"],
    ...(model.reasoning && reasoningEffort ? { reasoningEffort, reasoning: reasoningEffort !== "off" } : {}),
  };
  if (definition.protocol === "anthropic-messages") {
    return new AnthropicCompatibleModel({ ...common, authScheme: "x-api-key",
      compatibility: { supportsBudgetThinking: model.reasoning ?? false, supportsThinkingReplay: true } });
  }
  const path = endpoint.pathname.replace(/\/+$/, "");
  if (definition.protocol === "openai-chat-completions") {
    endpoint.pathname = path + "/chat/completions";
    return new OpenAICompletionsModel({ ...common, baseUrl: endpoint.href });
  }
  endpoint.pathname = path + "/responses";
  return createApiKeyResponsesModel({
    ...common, endpoint: endpoint.href,
    resolveRequestOptions(input) {
      const maxTokens = input.maxTokens ?? options.maxTokens;
      const temperature = input.temperature ?? options.temperature;
      return { model: model.id, inputCapabilities: common.inputCapabilities,
        ...(maxTokens === undefined ? {} : { maxTokens }), ...(temperature === undefined ? {} : { temperature }),
        ...(model.reasoning && reasoningEffort ? { reasoningEffort } : {}) };
    },
    buildRequestBody(input, request) {
      const messages = prependContextualUserMessage(transformModelMessages(input.messages, { normalizeToolCallId: preserveResponsesId }), input.contextualUser);
      const instructions = instructionText(messages, input.system ?? [], input.developer ?? []);
      return {
        model: request.model, stream: true, store: false,
        input: toResponsesInput(messages, common.inputCapabilities.includes("image"), "omit", preserveResponsesId),
        ...(instructions ? { instructions } : {}), ...(input.tools?.length ? { tools: toResponsesTools(input.tools) } : {}),
        ...(request.maxTokens === undefined ? {} : { max_output_tokens: request.maxTokens }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.reasoningEffort ? { reasoning: { effort: request.reasoningEffort === "off" ? "none" : request.reasoningEffort } } : {}),
      };
    },
  });
}
