import { isCredentialQueryKey } from "./persisted-error.js";
import {
  parseRuntimeArray, parseRuntimeBoolean, parseRuntimeEndpoint, parseRuntimeEnum, parseRuntimeIdentifier, parseRuntimeNonNegativeInteger,
  parseRuntimePositiveInteger, parseRuntimeRecord, parseRuntimeString, rejectRuntimeUnknownFields, RuntimeValidationError,
} from "./runtime-validation.js";

const protocols = ["openai-chat-completions", "openai-responses", "anthropic-messages"] as const;
export type CustomProviderProtocol = typeof protocols[number];

export interface CustomProviderModel {
  id: string;
  displayName?: string;
  contextWindowTokens?: number;
  inputCapabilities?: ("text" | "image")[];
  reasoning?: boolean;
}

export interface CustomProviderDefinition {
  id: string;
  displayName: string;
  protocol: CustomProviderProtocol;
  baseUrl: string;
  models: CustomProviderModel[];
}

export type CreateProviderRequest = CustomProviderDefinition & { apiKey?: string };
export interface DiscoverProviderModelsRequest {
  protocol: CustomProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
}

interface ProviderSummary {
  id: string;
  displayName: string;
  credential: { configured: boolean; source?: "environment" | "auth-file" | "oauth"; hint?: string };
  endpoint: string | null;
  modelCount: number;
  availableModelCount: number;
}
export type RuntimeProvider = ProviderSummary & (
  | { kind: "builtin"; auth: "api-key" | "oauth" }
  | { kind: "custom"; auth: "api-key"; protocol: CustomProviderProtocol; models: CustomProviderModel[] }
);
export interface RuntimeProviderList {
  providers: RuntimeProvider[];
  configPath: string;
  authPath: string;
  /** Set when providers.json cannot be read; custom providers are then left out. */
  configError?: string;
}
export interface RuntimeProviderControl {
  listProviders(): Promise<RuntimeProviderList>;
  createProvider(input: CreateProviderRequest): Promise<void>;
  updateProvider(input: CustomProviderDefinition): Promise<void>;
  deleteProvider(id: string): Promise<void>;
  setProviderCredential(id: string, apiKey: string): Promise<void>;
  deleteProviderCredential(id: string): Promise<void>;
  discoverProviderModels(input: DiscoverProviderModelsRequest, signal?: AbortSignal): Promise<{ models: string[] }>;
}

function label(value: unknown, path: string): string {
  const text = parseRuntimeIdentifier(value, path).trim();
  if (!text) throw new RuntimeValidationError(path, "must not be blank");
  return text;
}

export function parseProviderId(value: unknown, path = "providerId"): string {
  const id = parseRuntimeString(value, path, { maxChars: 128 });
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) throw new RuntimeValidationError(path, "must be a lowercase slug");
  return id;
}

export function parseProviderApiKey(value: unknown, path = "apiKey"): string {
  const key = parseRuntimeString(value, path, { maxChars: 8192 });
  if (/\p{Cc}/u.test(key) || !key.trim()) throw new RuntimeValidationError(path, "must be nonblank and free of control characters");
  return key.trim();
}

function parseBaseUrl(value: unknown, path: string): string {
  const raw = parseRuntimeString(value, path, { maxChars: 4096 }).trim();
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || raw.includes("#") || /\p{Cc}/u.test(raw)) {
    throw new RuntimeValidationError(path, "must be an HTTP(S) endpoint without userinfo or fragment");
  }
  return url.href;
}

function parseCustomModel(value: unknown, path: string): CustomProviderModel {
  const row = parseRuntimeRecord(value, path);
  rejectRuntimeUnknownFields(row, ["id", "displayName", "contextWindowTokens", "inputCapabilities", "reasoning"], path);
  const model: CustomProviderModel = { id: label(row.id, path + ".id") };
  if (row.displayName !== undefined) model.displayName = label(row.displayName, path + ".displayName");
  if (row.contextWindowTokens !== undefined) model.contextWindowTokens = parseRuntimePositiveInteger(row.contextWindowTokens, path + ".contextWindowTokens");
  if (row.reasoning !== undefined) model.reasoning = parseRuntimeBoolean(row.reasoning, path + ".reasoning");
  if (row.inputCapabilities !== undefined) model.inputCapabilities = parseRuntimeArray(row.inputCapabilities,
    (cap, p) => parseRuntimeEnum(cap, ["text", "image"] as const, p), path + ".inputCapabilities");
  return model;
}

function parseModels(value: unknown, path: string): CustomProviderModel[] {
  const models = parseRuntimeArray(value, parseCustomModel, path);
  if (new Set(models.map((m) => m.id)).size !== models.length) throw new RuntimeValidationError(path, "contains duplicate model ids");
  return models;
}

export function parseCustomProviderDefinition(value: unknown, path = "provider"): CustomProviderDefinition {
  const row = parseRuntimeRecord(value, path);
  rejectRuntimeUnknownFields(row, ["id", "displayName", "protocol", "baseUrl", "models"], path);
  const baseUrl = parseBaseUrl(row.baseUrl, path + ".baseUrl");
  new URL(baseUrl).searchParams.forEach((_value, name) => {
    if (isCredentialQueryKey(name)) throw new RuntimeValidationError(path + ".baseUrl", "must keep credentials in the API key field");
  });
  return {
    id: parseProviderId(row.id, path + ".id"),
    displayName: label(row.displayName, path + ".displayName"),
    protocol: parseRuntimeEnum(row.protocol, protocols, path + ".protocol"),
    baseUrl,
    models: parseModels(row.models, path + ".models"),
  };
}

export function parseCreateProviderRequest(value: unknown, path = "provider"): CreateProviderRequest {
  const { apiKey, ...definition } = parseRuntimeRecord(value, path);
  return { ...parseCustomProviderDefinition(definition, path), ...(apiKey === undefined ? {} : { apiKey: parseProviderApiKey(apiKey) }) };
}

export function parseDiscoverProviderModelsRequest(value: unknown, path = "discovery"): DiscoverProviderModelsRequest {
  const row = parseRuntimeRecord(value, path);
  rejectRuntimeUnknownFields(row, ["protocol", "baseUrl", "providerId", "apiKey"], path);
  return {
    protocol: parseRuntimeEnum(row.protocol, protocols, path + ".protocol"),
    baseUrl: parseBaseUrl(row.baseUrl, path + ".baseUrl"),
    ...(row.apiKey === undefined ? {} : { apiKey: parseProviderApiKey(row.apiKey) }),
    ...(row.providerId === undefined ? {} : { providerId: parseProviderId(row.providerId) }),
  };
}

export function parseDiscoveredProviderModels(value: unknown, path = "response"): { models: string[] } {
  const row = parseRuntimeRecord(value, path);
  return { models: parseRuntimeArray(row.models, label, path + ".models") };
}

function parseProvider(value: unknown, path: string): RuntimeProvider {
  const row = parseRuntimeRecord(value, path);
  const credential = parseRuntimeRecord(row.credential, path + ".credential");
  const summary: ProviderSummary = {
    id: parseProviderId(row.id, path + ".id"),
    displayName: label(row.displayName, path + ".displayName"),
    endpoint: row.endpoint === null ? null : parseRuntimeEndpoint(row.endpoint, path + ".endpoint"),
    credential: { configured: parseRuntimeBoolean(credential.configured, path + ".credential.configured") },
    modelCount: parseRuntimeNonNegativeInteger(row.modelCount, path + ".modelCount"),
    availableModelCount: parseRuntimeNonNegativeInteger(row.availableModelCount, path + ".availableModelCount"),
  };
  if (credential.source !== undefined) summary.credential.source = parseRuntimeEnum(credential.source, ["environment", "auth-file", "oauth"] as const, path + ".credential.source");
  if (credential.hint !== undefined) summary.credential.hint = parseRuntimeString(credential.hint, path + ".credential.hint", { maxChars: 4 });
  const kind = parseRuntimeEnum(row.kind, ["builtin", "custom"] as const, path + ".kind");
  if (kind === "builtin") return { ...summary, kind, auth: parseRuntimeEnum(row.auth, ["api-key", "oauth"] as const, path + ".auth") };
  return { ...summary, kind, auth: parseRuntimeEnum(row.auth, ["api-key"] as const, path + ".auth"),
    protocol: parseRuntimeEnum(row.protocol, protocols, path + ".protocol"), models: parseModels(row.models, path + ".models") };
}

export function parseRuntimeProviderList(value: unknown, path = "response"): RuntimeProviderList {
  const row = parseRuntimeRecord(value, path);
  return {
    configPath: parseRuntimeString(row.configPath, path + ".configPath"),
    authPath: parseRuntimeString(row.authPath, path + ".authPath"),
    providers: parseRuntimeArray(row.providers, parseProvider, path + ".providers"),
    ...(row.configError === undefined ? {} : { configError: parseRuntimeString(row.configError, path + ".configError", { maxChars: 500 }) }),
  };
}
