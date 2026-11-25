import {
  parseCreateProviderRequest, parseCustomProviderDefinition, parseDiscoverProviderModelsRequest, parseProviderId,
  type CreateProviderRequest, type CustomProviderDefinition, type DiscoverProviderModelsRequest, type RuntimeProvider,
  type RuntimeProviderControl, type RuntimeProviderList,
} from "@chili/protocol";
import { FileAuthStorage, type AuthCredential } from "./auth/storage.js";
import { getProviderCatalogStatus } from "./catalog.js";
import { assertCustomProviderId, customProviderConfigPath, readCustomProviders, sanitizedProviderEndpoint, withCustomProviders, writeCustomProviders } from "./custom-providers.js";
import { discoverModels } from "./discover-models.js";
import { readProviderEnvironment, type EnvironmentSource } from "./env.js";
import { listKnownModels } from "./models.js";
import { BUILTIN_PROVIDERS, isBuiltinProviderId } from "./provider-definition.js";

export class ProviderSettings implements RuntimeProviderControl {
  constructor(
    readonly authStorage = new FileAuthStorage(),
    readonly configPath = customProviderConfigPath(),
    private readonly env: EnvironmentSource = process.env,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async listProviders(): Promise<RuntimeProviderList> {
    let definitions: CustomProviderDefinition[] = [];
    let configError: string | undefined;
    try {
      definitions = readCustomProviders(this.configPath);
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error);
    }
    const auth = await this.authStorage.read();
    const connection = (id: string, baseUrl: string | undefined, modelCount: number, oauthOnly: boolean) => {
      const stored = Object.hasOwn(auth, id) ? auth[id] : undefined;
      const env = readProviderEnvironment(id, this.env);
      const credential = credentialSummary(stored, env.apiKey, oauthOnly);
      const status = getProviderCatalogStatus(id, {
        env: this.env,
        ...(stored ? { authStatus: {
          configured: stored.type === "oauth" || Boolean(stored.key?.trim()),
          type: stored.type, authPath: this.authStorage.authPath,
        } } : {}),
      });
      return {
        credential, endpoint: sanitizedProviderEndpoint(env.baseUrl ?? baseUrl),
        modelCount, availableModelCount: status.available ? modelCount : 0,
      };
    };
    const providers: RuntimeProvider[] = [];
    for (const [id, provider] of Object.entries(BUILTIN_PROVIDERS)) {
      const known = listKnownModels(id);
      const oauth = provider.auth === "oauth";
      providers.push({
        id, displayName: provider.displayName, kind: "builtin", auth: oauth ? "oauth" : "api-key",
        ...connection(id, known[0]?.baseUrl, known.length, oauth),
      });
    }
    for (const { id, displayName, protocol, models, baseUrl } of definitions) {
      providers.push({ id, displayName, kind: "custom", auth: "api-key", protocol, models, ...connection(id, baseUrl, models.length, false) });
    }
    return { providers, configPath: this.configPath, authPath: this.authStorage.authPath, ...(configError ? { configError } : {}) };
  }

  async createProvider(input: CreateProviderRequest): Promise<void> {
    const { apiKey, ...definition } = parseCreateProviderRequest(input);
    assertCustomProviderId(definition.id);
    await withCustomProviders(this.configPath, async (definitions) => {
      if (definitions.some((p) => p.id === definition.id)) throw Object.assign(new Error("Provider already exists"), { status: 409 });
      writeCustomProviders(this.configPath, [...definitions, definition]);
      if (apiKey !== undefined) {
        try {
          await this.authStorage.updateApiKey(definition.id, apiKey);
        } catch (error) {
          writeCustomProviders(this.configPath, definitions);
          throw error;
        }
      }
    });
  }

  async updateProvider(input: CustomProviderDefinition): Promise<void> {
    const definition = parseCustomProviderDefinition(input);
    assertCustomProviderId(definition.id);
    await withCustomProviders(this.configPath, (definitions) => {
      requireProvider(definition.id, definitions);
      writeCustomProviders(this.configPath, definitions.map((p) => p.id === definition.id ? definition : p));
    });
  }

  async deleteProvider(id: string): Promise<void> {
    assertCustomProviderId(id);
    await withCustomProviders(this.configPath, async (definitions) => {
      requireProvider(id, definitions);
      await this.authStorage.updateApiKey(id, undefined);
      writeCustomProviders(this.configPath, definitions.filter((p) => p.id !== id));
    });
  }

  setProviderCredential(id: string, apiKey: string): Promise<void> {
    return this.changeCredential(id, apiKey);
  }

  deleteProviderCredential(id: string): Promise<void> {
    return this.changeCredential(id, undefined);
  }

  private changeCredential(id: string, apiKey: string | undefined): Promise<void> {
    if (isBuiltinProviderId(id)) {
      // Built-in keys do not depend on providers.json, so a broken file cannot block them.
      if (apiKey !== undefined && BUILTIN_PROVIDERS[id].auth === "oauth") return Promise.reject(new TypeError("This provider uses OAuth login"));
      return this.authStorage.updateApiKey(id, apiKey);
    }
    return withCustomProviders(this.configPath, async (definitions) => {
      requireProvider(id, definitions);
      await this.authStorage.updateApiKey(id, apiKey);
    });
  }

  async discoverProviderModels(input: DiscoverProviderModelsRequest, signal?: AbortSignal): Promise<{ models: string[] }> {
    const request = parseDiscoverProviderModelsRequest(input);
    let apiKey = request.apiKey;
    if (request.providerId) {
      const id = request.providerId;
      if (apiKey === undefined) {
        // Read the endpoint and its API key under the same lock as definition edits.
        // Release the lock before making the outbound discovery request.
        const connection = await withCustomProviders(this.configPath, async (definitions) => {
          requireProvider(id, definitions);
          const custom = definitions.find((p) => p.id === id);
          const environment = readProviderEnvironment(id, this.env);
          const configured = custom?.baseUrl ?? environment.baseUrl ?? listKnownModels(id)[0]?.baseUrl;
          const url = configured && URL.canParse(configured) ? new URL(configured) : undefined;
          const requested = new URL(request.baseUrl);
          if (!url || url.origin !== requested.origin
            || url.pathname.replace(/\/+$/, "") !== requested.pathname.replace(/\/+$/, "")
            || (requested.search && url.search !== requested.search) || (custom && custom.protocol !== request.protocol)) {
            throw new TypeError("Stored credentials require the provider's configured endpoint and protocol");
          }
          const stored = await this.authStorage.get(id);
          const key = environment.apiKey || (stored?.type === "api_key" ? stored.key : undefined);
          return { baseUrl: url.href, key };
        });
        request.baseUrl = connection.baseUrl;
        apiKey = connection.key;
      } else {
        requireProvider(id, readCustomProviders(this.configPath));
      }
    }
    return discoverModels(request, apiKey, this.fetchImpl, signal);
  }
}

function requireProvider(id: string, custom: CustomProviderDefinition[]): void {
  parseProviderId(id);
  if (!isBuiltinProviderId(id) && !custom.some((p) => p.id === id)) throw Object.assign(new Error("Unknown provider"), { status: 404 });
}

function credentialSummary(stored: AuthCredential | undefined, envKey: string | undefined, oauthOnly: boolean): RuntimeProvider["credential"] {
  if (envKey?.trim()) return { configured: true, source: "environment" };
  if (oauthOnly && stored?.type === "oauth") return { configured: true, source: "oauth" };
  const key = stored?.type === "api_key" ? stored.key?.trim() : undefined;
  if (!oauthOnly && key) return { configured: true, source: "auth-file", ...(key.length > 4 ? { hint: key.slice(-4) } : {}) };
  return { configured: false };
}
