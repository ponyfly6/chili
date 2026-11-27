import type {
  ModelRequestLimits,
  ModelRequestLimitsInput,
  ModelRouter,
  ModelSelectionInfo,
  ModelStreamEvent,
  ModelStreamInput,
} from "@chili/core";
import type { CustomProviderModel, ModelSelection, RuntimeModelDescriptor, ServiceTier } from "@chili/protocol";
import {
  BUILTIN_PROVIDERS,
  assertProviderConnectionOptions,
  canonicalizeProviderModel,
  createRegisteredProviderModel,
  createCustomProviderModel,
  readCustomProvidersLeniently,
  FileAuthStorage,
  findKnownModel,
  getModelSelectionAvailableReasoningLevels,
  inferBuiltinProviderId,
  isBuiltinProviderId,
  listModelCatalogFromStorage,
  listKnownModels,
  REASONING_LEVELS,
  readProviderEnvironment,
  resolveBuiltinProviderId,
  resolveProviderModelOptions,
  scopeProviderModelOptions,
  suggestKnownModel,
  type BuiltinProviderId,
  type ChiliModel,
  type ModelStreamInput as ProviderModelStreamInput,
  type ProviderModelOptions,
  type ReasoningLevel,
  type ResolvedProviderModelOptions,
} from "@chili/providers";
import { FakeModelRouter } from "./fake-model.js";

export type HostModelName = string;
export type HostProviderName = BuiltinProviderId;
export type HostReasoningLevel = ReasoningLevel;

export interface HostModelSelection {
  provider?: string;
  model?: HostModelName;
  reasoningLevel?: HostReasoningLevel;
  serviceTier?: ServiceTier;
}

type HostModelOptions = ProviderModelOptions & HostModelSelection & { profileId?: string; configPath?: string };
const DEFAULT_CUSTOM_MAX_TOKENS = 4096;
const DEFAULT_PROVIDER: HostProviderName = "minimax";

export async function createHostModel(selection?: HostModelName | HostModelSelection, options: HostModelOptions = {}): Promise<ModelRouter> {
  const config = normalizeCreateHostModelInput(selection, options);
  const defaultSelection = resolveHostModelSelection(config.provider, config.model, config.configPath);
  const baseOptions = providerBaseOptions(config);

  if (defaultSelection.kind === "fake") return new FakeModelRouter();
  if (defaultSelection.kind === "provider") assertProviderConnectionOptions(defaultSelection.provider, baseOptions);

  const routerOptions: HostProviderRouterOptions = {
    defaultSelection,
    ...(config.configPath ? { configPath: config.configPath } : {}),
    baseOptions,
    ...(config.profileId !== undefined ? { profileId: config.profileId } : {}),
  };
  const literalCustomId = defaultSelection.kind === "custom"
    && (config.model === defaultSelection.model || config.model === defaultSelection.provider + "/" + defaultSelection.model);
  const reasoning = config.reasoningLevel ?? (!literalCustomId && config.model ? splitReasoningSuffix(config.model).reasoningLevel : undefined);
  if (reasoning !== undefined) routerOptions.defaultReasoningLevel = reasoning;
  if (config.serviceTier !== undefined) routerOptions.defaultServiceTier = config.serviceTier;
  return new HostProviderRouter(routerOptions);
}

export function resolveHostRuntimeModelSelection(selection: HostModelSelection, configPath?: string): ModelSelection | undefined {
  const resolved = resolveHostModelSelection(selection.provider, selection.model, configPath);
  if (resolved.kind === "fake") return undefined;
  if (resolved.kind === "custom") return { provider: resolved.provider, model: resolved.model };
  const providerOptions = resolveProviderModelOptions(resolved.provider, resolved.model ? { model: resolved.model } : {});
  const model = providerOptions.model;
  if (!model) return undefined;
  return { provider: resolved.provider, model };
}

function normalizeCreateHostModelInput(
  selection: HostModelName | HostModelSelection | undefined,
  options: HostModelOptions,
): HostModelOptions {
  return typeof selection === "string"
    ? { ...options, model: selection }
    : { ...options, ...selection };
}

function providerBaseOptions(input: HostModelOptions): ProviderModelOptions {
  const options: ProviderModelOptions = {};
  if (input.env !== undefined) options.env = input.env;
  if (input.apiKey !== undefined) options.apiKey = input.apiKey;
  if (input.baseUrl !== undefined) options.baseUrl = input.baseUrl;
  if (input.maxTokens !== undefined) options.maxTokens = input.maxTokens;
  if (input.temperature !== undefined) options.temperature = input.temperature;
  if (input.fetch !== undefined) options.fetch = input.fetch;
  if (input.headers !== undefined) options.headers = input.headers;
  if (input.authStorage !== undefined) options.authStorage = input.authStorage;
  if (input.serviceTier !== undefined) options.serviceTier = input.serviceTier;
  if (input.reasoningMode !== undefined) options.reasoningMode = input.reasoningMode;
  if (input.reasoningContext !== undefined) options.reasoningContext = input.reasoningContext;
  return options;
}

type ResolvedHostModelSelection =
  | { kind: "custom"; provider: string; model: string; descriptor: CustomProviderModel }
  | { kind: "fake"; model?: string }
  | { kind: "provider"; provider: HostProviderName; model?: string };

function resolveHostModelSelection(providerInput: string | undefined, modelInput: string | undefined, configPath?: string): ResolvedHostModelSelection {
  const reference = modelInput?.trim() ?? "";
  const slash = reference.indexOf("/");
  const candidate = providerInput?.trim() || (slash > 0 ? reference.slice(0, slash) : undefined);
  if (candidate && !resolveBuiltinProviderId(candidate)) {
    const definition = readCustomProvidersLeniently(configPath).find((def) => def.id === candidate);
    if (definition) {
      const qualified = reference.startsWith(candidate + "/") ? reference.slice(candidate.length + 1) : reference;
      const descriptor = reference
        ? definition.models.find((model) => model.id === reference || model.id === qualified)
          ?? definition.models.find((model) => model.id === splitReasoningSuffix(qualified).model)
        : definition.models[0];
      if (!descriptor) throw new Error(`Unknown model for custom provider ${candidate}`);
      return { kind: "custom", provider: candidate, model: descriptor.id, descriptor };
    }
  }
  const provider = normalizeProviderName(providerInput);
  let model = modelInput?.trim();
  if (model) {
    const parsed = splitReasoningSuffix(model);
    model = parsed.model;
  }

  if (!model) {
    return { kind: "provider", provider: provider ?? DEFAULT_PROVIDER };
  }

  const modelAlias = normalizeSpecialModelAlias(model);
  if (!provider && modelAlias) return modelAlias;

  const split = splitProviderModelReference(model);
  if (provider) {
    if (split && split.provider !== provider) {
      throw new Error(`--model ${model} conflicts with --provider ${provider}`);
    }
    const resolvedModel = canonicalizeProviderModel(provider, split?.model ?? model);
    return { kind: "provider", provider, model: resolvedModel };
  }

  if (split) {
    const resolvedModel = canonicalizeProviderModel(split.provider, split.model);
    return { kind: "provider", provider: split.provider, model: resolvedModel };
  }

  const exact = findKnownModelByBareId(model);
  if (exact) return { kind: "provider", provider: exact.provider, model: exact.model };

  const heuristicProvider = inferBuiltinProviderId(model);
  if (heuristicProvider) {
    const resolvedModel = canonicalizeProviderModel(heuristicProvider, model);
    return { kind: "provider", provider: heuristicProvider, model: resolvedModel };
  }

  return { kind: "provider", provider: DEFAULT_PROVIDER, model };
}

function normalizeProviderName(value: string | undefined): HostProviderName | undefined {
  if (!value) return undefined;
  const provider = resolveBuiltinProviderId(value);
  if (!provider) throw new Error(`Unknown provider: ${value}`);
  return provider;
}

function normalizeSpecialModelAlias(value: string): ResolvedHostModelSelection | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "fake") return { kind: "fake" };
  const provider = resolveBuiltinProviderId(normalized);
  return provider ? { kind: "provider", provider } : undefined;
}

function splitProviderModelReference(value: string): { provider: HostProviderName; model: string } | undefined {
  const slashIndex = value.indexOf("/");
  if (slashIndex === -1) return undefined;
  const provider = resolveBuiltinProviderId(value.slice(0, slashIndex).trim().toLowerCase());
  const model = value.slice(slashIndex + 1).trim();
  if (!provider || !model) return undefined;
  return { provider, model };
}

function findKnownModelByBareId(model: string): { provider: HostProviderName; model: string } | undefined {
  const normalized = model.toLowerCase();
  const matches = listKnownModels()
    .filter((descriptor) => isBuiltinProviderId(descriptor.provider) && descriptor.model.toLowerCase() === normalized)
    .map((descriptor) => ({ provider: descriptor.provider as HostProviderName, model: descriptor.model }));
  return matches.length === 1 ? matches[0] : undefined;
}

function splitReasoningSuffix(value: string): { model: string; reasoningLevel?: HostReasoningLevel } {
  const trimmed = value.trim();
  const colonIndex = trimmed.lastIndexOf(":");
  if (colonIndex === -1) return { model: trimmed };
  const suffix = trimmed.slice(colonIndex + 1);
  if (!isReasoningLevel(suffix)) return { model: trimmed };
  const model = trimmed.slice(0, colonIndex).trim();
  if (!model) throw new Error(`Model reference ${value} is missing a model before the thinking suffix`);
  return { model, reasoningLevel: suffix };
}

function isReasoningLevel(value: string): value is HostReasoningLevel {
  return (REASONING_LEVELS as readonly string[]).includes(value);
}

interface HostProviderRouterOptions {
  defaultSelection: Exclude<ResolvedHostModelSelection, { kind: "fake" }>;
  configPath?: string;
  defaultReasoningLevel?: HostReasoningLevel;
  defaultServiceTier?: ServiceTier;
  baseOptions: ProviderModelOptions;
  profileId?: string;
}

class HostProviderRouter implements ModelRouter {
  constructor(private readonly options: HostProviderRouterOptions) {}

  async listModels(): Promise<readonly RuntimeModelDescriptor[]> {
    const customProviders = readCustomProvidersLeniently(this.options.configPath);
    const catalog = await listModelCatalogFromStorage(
      undefined,
      this.options.baseOptions.authStorage ?? new FileAuthStorage(),
      { customProviders, ...(this.options.baseOptions.env ? { env: this.options.baseOptions.env } : {}) },
    );
    const supported = new Set([...Object.keys(BUILTIN_PROVIDERS), ...customProviders.map((def) => def.id)]);
    return catalog.filter((model) => supported.has(model.provider)).map((model) => {
      const endpoint = safeEndpointOrigin(model.endpoint);
      const connectionLabel = isBuiltinProviderId(model.provider) ? BUILTIN_PROVIDERS[model.provider].connectionLabel : undefined;
      return {
        provider: model.provider,
        model: model.model,
        ...(model.displayName ? { displayName: model.displayName } : {}),
        ...(model.providerDisplayName ? { providerDisplayName: model.providerDisplayName } : {}),
        ...(connectionLabel ? { connectionLabel } : {}),
        authSource: model.authSource,
        ...(endpoint ? { endpoint } : {}),
        available: model.available,
        ...(model.capabilities ? { capabilities: { ...model.capabilities } } : {}),
        ...(model.inputCapabilities ? { inputCapabilities: [...model.inputCapabilities] } : {}),
        ...(model.contextWindowTokens !== undefined ? { contextWindowTokens: model.contextWindowTokens } : {}),
        ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
        reasoningLevels: [...getModelSelectionAvailableReasoningLevels(model)],
        ...(model.serviceTiers ? { serviceTiers: [...model.serviceTiers] } : {}),
        ...(model.default !== undefined ? { default: model.default } : {}),
      };
    });
  }

  async *stream(input: ModelStreamInput): AsyncIterable<ModelStreamEvent> {
    const extended = input as ExtendedModelStreamInput;
    const selection = this.selectionForInput(extended);
    if (selection.kind === "fake") {
      yield* new FakeModelRouter().stream(input);
      return;
    }
    const reasoningLevel = reasoningLevelForInput(extended, this.options.defaultReasoningLevel);
    if (selection.kind === "custom") {
      const base = this.options.baseOptions;
      const storage = base.authStorage ?? new FileAuthStorage();
      const model = await createCustomProviderModel(selection.provider, selection.model, storage, {
        maxTokens: base.maxTokens ?? DEFAULT_CUSTOM_MAX_TOKENS,
        ...(base.fetch ? { fetch: base.fetch } : {}),
        ...(base.temperature !== undefined ? { temperature: base.temperature } : {}),
        ...(reasoningLevel ? { reasoningEffort: reasoningLevel } : {}),
      }, this.options.configPath);
      yield* new ProviderModelRouterAdapter(model, this.options.profileId).stream(input);
      return;
    }
    const serviceTier = serviceTierForInput(extended, this.options.defaultServiceTier);
    const providerOptions = this.optionsForProvider(selection, reasoningLevel, serviceTier);
    if (BUILTIN_PROVIDERS[selection.provider].auth === "api_key"
      && providerOptions.apiKey === undefined
      && !readProviderEnvironment(selection.provider, providerOptions.env).apiKey) {
      const storage = this.options.baseOptions.authStorage ?? new FileAuthStorage();
      const credential = await storage.get(selection.provider);
      if (credential?.type === "api_key") providerOptions.apiKey = credential.key;
    }
    const model = createRegisteredProviderModel(selection.provider, providerOptions);
    yield* new ProviderModelRouterAdapter(model, this.options.profileId).stream(input);
  }

  resolveRequestLimits(input: ModelRequestLimitsInput): ModelRequestLimits | undefined {
    const extended = input as ExtendedModelStreamInput;
    const selection = this.selectionForInput(extended);
    if (selection.kind === "fake") return undefined;
    if (selection.kind === "custom") {
      return {
        ...(selection.descriptor.contextWindowTokens ? { contextWindowTokens: selection.descriptor.contextWindowTokens } : {}),
        requestMaxOutputTokens: this.options.baseOptions.maxTokens ?? DEFAULT_CUSTOM_MAX_TOKENS,
      };
    }
    const reasoningLevel = reasoningLevelForInput(extended, this.options.defaultReasoningLevel);
    const serviceTier = serviceTierForInput(extended, this.options.defaultServiceTier);
    return requestLimitsForProvider(
      selection.provider,
      this.optionsForProvider(selection, reasoningLevel, serviceTier),
    );
  }

  resolveModelSelectionInfo(input: ModelRequestLimitsInput): ModelSelectionInfo | undefined {
    const extended = input as ExtendedModelStreamInput;
    const selection = this.selectionForInput(extended);
    if (selection.kind === "fake") return undefined;
    if (selection.kind === "custom") {
      return {
        origin: "custom",
        effectiveLimits: {
          ...(selection.descriptor.contextWindowTokens ? { contextWindowTokens: selection.descriptor.contextWindowTokens } : {}),
          requestMaxOutputTokens: this.options.baseOptions.maxTokens ?? DEFAULT_CUSTOM_MAX_TOKENS,
          inputCapabilities: [...(selection.descriptor.inputCapabilities ?? ["text"])],
        },
      };
    }
    const reasoningLevel = reasoningLevelForInput(extended, this.options.defaultReasoningLevel);
    const serviceTier = serviceTierForInput(extended, this.options.defaultServiceTier);
    const providerOptions = this.optionsForProvider(selection, reasoningLevel, serviceTier);
    const descriptor = findKnownModel(selection.provider, providerOptions.model);
    if (descriptor) {
      return {
        origin: "catalog",
        effectiveLimits: {
          ...(descriptor.contextWindowTokens !== undefined ? { contextWindowTokens: descriptor.contextWindowTokens } : {}),
          requestMaxOutputTokens: providerOptions.maxTokens,
          ...(descriptor.inputCapabilities ? { inputCapabilities: [...descriptor.inputCapabilities] } : {}),
        },
      };
    }
    const suggested = suggestKnownModel(selection.provider, providerOptions.model);
    return {
      origin: "unregistered",
      effectiveLimits: {
        requestMaxOutputTokens: providerOptions.maxTokens,
        inputCapabilities: ["text"],
      },
      ...(suggested ? { suggestedModel: { provider: suggested.provider, model: suggested.model } } : {}),
    };
  }

  private selectionForInput(input: ExtendedModelStreamInput): ResolvedHostModelSelection {
    const override = modelSelectionForInput(input);
    const fallback = this.options.defaultSelection;
    if (!override && fallback.kind !== "custom") return fallback;
    const selected = override ?? fallback;
    return resolveHostModelSelection(selected.provider, selected.model, this.options.configPath);
  }

  private optionsForProvider(
    selection: Extract<ResolvedHostModelSelection, { kind: "provider" }>,
    reasoningLevel: HostReasoningLevel | undefined,
    serviceTier: ServiceTier | undefined,
  ): ResolvedProviderModelOptions {
    return resolveProviderModelOptions(selection.provider, {
      ...scopeProviderModelOptions(this.options.baseOptions, this.options.defaultSelection.provider, selection.provider),
      ...(selection.model ? { model: selection.model } : {}),
    }, {
      ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
      ...(serviceTier !== undefined ? { serviceTier } : {}),
    });
  }
}

type ExtendedModelStreamInput = ModelStreamInput & {
  model?: unknown;
  modelSelection?: unknown;
  provider?: unknown;
  reasoning?: unknown;
  reasoningLevel?: unknown;
  serviceTier?: unknown;
  thinking?: unknown;
  maxTokens?: number;
  temperature?: number;
};

function modelSelectionForInput(input: ExtendedModelStreamInput): { provider?: string; model?: string } | undefined {
  const fromSelection = parseModelSelectionValue(input.modelSelection);
  if (fromSelection) return fromSelection;
  const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
  const provider = typeof input.provider === "string" && input.provider.trim() ? input.provider.trim() : undefined;
  if (!model && !provider) return undefined;
  return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
}

function parseModelSelectionValue(value: unknown): { provider?: string; model?: string } | undefined {
  if (typeof value === "string" && value.trim()) return { model: value.trim() };
  if (!isRecord(value)) return undefined;
  const provider = stringProperty(value, "provider");
  const model = stringProperty(value, "model") ?? stringProperty(value, "modelId") ?? stringProperty(value, "id");
  if (!provider && !model) return undefined;
  return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
}

function reasoningLevelForInput(
  input: ExtendedModelStreamInput,
  defaultReasoningLevel: HostReasoningLevel | undefined,
): HostReasoningLevel | undefined {
  const candidates = [input.reasoningLevel, input.thinking, input.reasoning];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && isReasoningLevel(candidate)) return candidate;
  }
  return defaultReasoningLevel;
}

function serviceTierForInput(
  input: ExtendedModelStreamInput,
  defaultServiceTier: ServiceTier | undefined,
): ServiceTier | undefined {
  return input.serviceTier === "fast" || input.serviceTier === "standard" ? input.serviceTier : defaultServiceTier;
}

function stringProperty(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function requestLimitsForProvider(
  provider: HostProviderName,
  options: ProviderModelOptions,
): ModelRequestLimits | undefined {
  const descriptor = options.model ? findKnownModel(provider, options.model) : undefined;
  const limits: ModelRequestLimits = {};
  if (descriptor?.contextWindowTokens !== undefined) {
    limits.contextWindowTokens = descriptor.contextWindowTokens;
  }
  if (options.maxTokens !== undefined) {
    limits.requestMaxOutputTokens = options.maxTokens;
  }
  return Object.keys(limits).length > 0 ? limits : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeEndpointOrigin(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const endpoint = new URL(value);
    if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") return undefined;
    return endpoint.origin;
  } catch {
    return undefined;
  }
}

class ProviderModelRouterAdapter implements ModelRouter {
  constructor(private readonly model: ChiliModel, private readonly profileId?: string) {}

  async *stream(input: ModelStreamInput): AsyncIterable<ModelStreamEvent> {
    for await (const event of this.model.stream(toProviderInput(input, this.profileId))) {
      yield enrichMetadata(event);
    }
  }
}

function enrichMetadata(event: ModelStreamEvent): ModelStreamEvent {
  if (event.type !== "metadata" || !event.provider || !event.model) return event;
  const descriptor = findKnownModel(event.provider, event.model);
  if (!descriptor) return event;

  const output: Extract<ModelStreamEvent, { type: "metadata" }> = { ...event };
  if (output.contextWindowTokens === undefined && descriptor.contextWindowTokens !== undefined) {
    output.contextWindowTokens = descriptor.contextWindowTokens;
  }
  if (output.maxOutputTokens === undefined && descriptor.maxOutputTokens !== undefined) {
    output.maxOutputTokens = descriptor.maxOutputTokens;
  }
  return output;
}

function toProviderInput(input: ModelStreamInput, profileId?: string): ProviderModelStreamInput {
  const extended = input as ExtendedModelStreamInput;
  const providerInput: ProviderModelStreamInput = {
    messages: input.messages,
    tools: input.tools,
    ...(input.toolDeclarations ? { toolDeclarations: input.toolDeclarations } : {}),
    system: input.system,
    metadata: {
      sessionId: input.sessionId,
      turnId: input.turnId,
    },
  };
  if (input.developer !== undefined) providerInput.developer = input.developer;
  if (input.contextualUser !== undefined) providerInput.contextualUser = input.contextualUser;
  if (input.signal) providerInput.signal = input.signal;
  if (input.requestTimeoutMs !== undefined) providerInput.requestTimeoutMs = input.requestTimeoutMs;
  if (input.onRequestIdentity) {
    const onRequestIdentity = input.onRequestIdentity;
    providerInput.onRequestIdentity = async (identity) => {
      // Explicitly copy the audit fields; provider internals must never persist credentials.
      await onRequestIdentity({
        provider: identity.provider,
        model: identity.model,
        ...(identity.accountId !== undefined ? { accountId: identity.accountId } : {}),
        ...(identity.credentialVersion !== undefined ? { credentialVersion: identity.credentialVersion } : {}),
        ...(profileId !== undefined ? { profileId } : {}),
      });
    };
  }
  if (input.serviceTier !== undefined) providerInput.serviceTier = input.serviceTier;
  if (extended.maxTokens !== undefined) providerInput.maxTokens = extended.maxTokens;
  if (extended.temperature !== undefined) providerInput.temperature = extended.temperature;
  return providerInput;
}
