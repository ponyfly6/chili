import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCustomProviderDefinition, parseRuntimeArray, type CustomProviderDefinition, type CustomProviderModel } from "@chili/protocol";
import { defaultChiliHome } from "./auth/storage.js";
import { resolveBuiltinProviderId } from "./provider-definition.js";
import { withFileLock } from "./file-lock.js";
import { listKnownModels } from "./models.js";
import type { ModelDescriptor } from "./types.js";

export function customProviderConfigPath(home = defaultChiliHome()): string {
  return join(home, "providers.json");
}

export function assertCustomProviderId(id: string): void {
  if (resolveBuiltinProviderId(id) || id === "fake") throw new TypeError("This provider id belongs to a built-in provider or alias");
}

export function readCustomProviders(path = customProviderConfigPath()): CustomProviderDefinition[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const definitions = parseRuntimeArray(JSON.parse(raw), parseCustomProviderDefinition, "providers");
    const ids = new Set<string>();
    for (const { id } of definitions) {
      assertCustomProviderId(id);
      if (ids.has(id)) throw new Error("duplicate provider id");
      ids.add(id);
    }
    return definitions;
  } catch {
    throw new Error("Invalid custom provider definitions in providers.json");
  }
}

/** Catalog and routing keep built-in providers usable while providers.json is mid-edit or invalid. */
export function readCustomProvidersLeniently(path = customProviderConfigPath()): CustomProviderDefinition[] {
  try {
    return readCustomProviders(path);
  } catch {
    return [];
  }
}

/** Serialize compound definition/auth operations across sidecars sharing this profile. */
export function withCustomProviders<T>(path: string, operation: (definitions: CustomProviderDefinition[]) => T | Promise<T>): Promise<T> {
  return withFileLock(path + ".coord.sqlite", () => operation(readCustomProviders(path)));
}

/** Caller holds the config writer lock. The temporary file has private permissions before publication. */
export function writeCustomProviders(path: string, definitions: CustomProviderDefinition[]): void {
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(definitions, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function catalogModels(provider?: string, definitions: readonly CustomProviderDefinition[] = readCustomProvidersLeniently()) {
  const models = [...listKnownModels(provider)];
  const names: Record<string, string> = Object.create(null);
  for (const definition of definitions) {
    if (provider && definition.id !== provider) continue;
    names[definition.id] = definition.displayName;
    models.push(...definition.models.map((model) => customModelDescriptor(definition, model)));
  }
  return { models, names };
}

function customModelDescriptor(provider: CustomProviderDefinition, model: CustomProviderModel): ModelDescriptor {
  return {
    provider: provider.id,
    model: model.id,
    baseUrl: sanitizedProviderEndpoint(provider.baseUrl)!,
    apiFamily: provider.protocol === "openai-chat-completions" ? "openai-completions" : provider.protocol,
    ...(model.displayName ? { displayName: model.displayName } : {}),
    ...(model.contextWindowTokens ? { contextWindowTokens: model.contextWindowTokens } : {}),
    inputCapabilities: model.inputCapabilities ?? ["text"],
    capabilities: { streaming: true, reasoning: model.reasoning ?? false },
  };
}

export function sanitizedProviderEndpoint(baseUrl: string | undefined): string | null {
  if (!baseUrl || !URL.canParse(baseUrl)) return null;
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.origin + url.pathname;
}
