import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CustomProviderDefinition } from "@chili/protocol";
import { FileAuthStorage } from "./auth/storage.js";
import { listModelCatalog } from "./catalog.js";
import { customProviderConfigPath, readCustomProvidersLeniently } from "./custom-providers.js";
import { BUILTIN_PROVIDERS } from "./provider-definition.js";
import { ProviderSettings } from "./provider-settings.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const custom: CustomProviderDefinition = {
  id: "lab", displayName: "Lab", baseUrl: "https://lab.invalid/gateway/v1", protocol: "openai-chat-completions",
  models: [{ id: "org/model", contextWindowTokens: 1024, reasoning: true, inputCapabilities: ["text", "image"] }],
};
const oauth = { type: "oauth", accountId: "private-account", access: "private-access", refresh: "private-refresh", expires: 999 } as const;
async function fixture(env: Record<string, string> = {}, fetchImpl?: typeof fetch) {
  const home = await mkdtemp(join(tmpdir(), "chili-provider-settings-"));
  directories.push(home);
  const storage = new FileAuthStorage(join(home, "separate-auth.json"));
  return new ProviderSettings(storage, customProviderConfigPath(home), env, fetchImpl);
}

test("settings preserve OAuth, revisions, and unrelated entries under concurrent auth writes", async () => {
  const settings = await fixture();
  const storage = settings.authStorage;
  const initial = { "openai-codex": oauth, lab: { ...oauth, revision: "keep" }, old: { type: "api_key", key: "old-secret", revision: "old-revision" } } as const;
  await writeFile(storage.authPath, JSON.stringify(initial));
  await Promise.all([storage.updateApiKey("kimi", "  first-secret  "), new FileAuthStorage(storage.authPath).updateApiKey("openai", "second-secret")]);
  const revision = (await storage.get("kimi"))?.revision;
  expect(revision).toBeString();
  expect(await storage.get("kimi")).toMatchObject({ type: "api_key", key: "first-secret" });
  await storage.updateApiKey("kimi", "rotated");
  expect((await storage.get("kimi"))?.revision).not.toBe(revision);
  for (const key of [undefined, "replacement"]) await expect(storage.updateApiKey("lab", key)).rejects.toThrow("OAuth");
  await expect(settings.createProvider({ ...custom, apiKey: "replacement" })).rejects.toThrow("OAuth");
  expect((await settings.listProviders()).providers.some((p) => p.id === "lab")).toBe(false);
  await settings.createProvider(custom);
  await expect(settings.deleteProvider("lab")).rejects.toThrow("OAuth");
  await expect(settings.deleteProviderCredential("openai-codex")).rejects.toThrow("OAuth");
  await storage.updateApiKey("kimi", undefined);
  expect(await storage.read()).toEqual({ ...initial, openai: { type: "api_key", key: "second-secret", revision: expect.any(String) } });
});

test("provider list reports effective credential sources and counts without disclosing keys or OAuth details", async () => {
  const settings = await fixture({ OPENAI_API_KEY: "private-env", OPENAI_BASE_URL: "https://user:password@api.invalid/v1?token=query-secret#fragment" });
  await settings.authStorage.write({ "openai-codex": oauth });
  await settings.setProviderCredential("openai", "shadowed-stored-key");
  await settings.createProvider({ ...custom, apiKey: "private-lab-1234" });
  await settings.setProviderCredential("codex-api", "tiny");
  const result = await settings.listProviders();
  expect(result.authPath).toBe(settings.authStorage.authPath);
  expect(result.configPath).toBe(settings.configPath);
  expect(result.providers.map((p) => p.id).sort()).toEqual([...Object.keys(BUILTIN_PROVIDERS), custom.id].sort());
  const provider = (id: string) => result.providers.find((p) => p.id === id);
  expect(provider("lab")).toMatchObject({ kind: "custom", auth: "api-key", credential: { configured: true, source: "auth-file", hint: "1234" },
    endpoint: custom.baseUrl, availableModelCount: 1, modelCount: 1, models: custom.models, protocol: custom.protocol });
  expect(provider("openai")).toMatchObject({ kind: "builtin", credential: { configured: true, source: "environment" }, endpoint: "https://api.invalid/v1" });
  expect(provider("openai-codex")).toMatchObject({ auth: "oauth", credential: { configured: true, source: "oauth" } });
  expect(provider("codex-api")).toMatchObject({ credential: { configured: true, source: "auth-file" }, availableModelCount: 0, endpoint: null });
  for (const secret of ["private-", "shadowed-stored-key", "tiny", "password", "query-secret", "fragment", "user:"]) {
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  await settings.deleteProviderCredential("openai");
  expect((await settings.listProviders()).providers.find((p) => p.id === "openai")?.credential).toEqual({ configured: true, source: "environment" });
});

test("custom CRUD persists private definitions and serializes concurrent settings instances", async () => {
  const settings = await fixture();
  const peer = new ProviderSettings(settings.authStorage, settings.configPath, {});
  await Promise.all([settings.createProvider({ ...custom, apiKey: "secret-token" }), peer.createProvider({ ...custom, id: "peer" })]);
  expect((await stat(settings.configPath)).mode & 0o777).toBe(0o600);
  expect(await readFile(settings.configPath, "utf8")).not.toContain("secret-token");
  await expect(peer.createProvider(custom)).rejects.toThrow("already exists");
  await expect(peer.createProvider({ ...custom, id: "query-key", baseUrl: custom.baseUrl + "?api_key=secret" })).rejects.toThrow("API key field");
  for (const id of ["codex", "claude", "openai", "Mixed Case"]) await expect(peer.createProvider({ ...custom, id })).rejects.toThrow();
  await expect(settings.deleteProvider("minimax")).rejects.toThrow("built-in");
  await expect(peer.updateProvider({ ...custom, id: "kimi" })).rejects.toThrow("built-in");
  await expect(settings.setProviderCredential("unknown", "key")).rejects.toThrow("Unknown");
  for (const key of [" ", "x".repeat(8193), "key\n", "key\u0000", "\u0085key"]) {
    await expect(settings.setProviderCredential("lab", key)).rejects.toThrow();
  }
  await peer.updateProvider({ ...custom, displayName: "Local", models: [{ id: "new" }] });
  expect((await settings.listProviders()).providers.find((p) => p.id === "lab")).toMatchObject({ displayName: "Local", models: [{ id: "new" }] });
  expect(await settings.authStorage.get("lab")).toMatchObject({ key: "secret-token" });
  await settings.deleteProvider("lab");
  expect(await settings.authStorage.get("lab")).toBeUndefined();
  expect((await peer.listProviders()).providers.filter((p) => p.kind === "custom").map((p) => p.id)).toEqual(["peer"]);
});

test("discovery scopes credentials, authenticates both protocols, and bounds chunked upstream data", async () => {
  const requests: Request[] = [];
  const responses: Response[] = [];
  const settings = await fixture({}, (async (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    expect(request.redirect).toBe("error");
    return responses.shift() ?? Response.json({ data: [{ id: "a" }, { id: "a" }, { id: "b" }] });
  }) as typeof fetch);
  await settings.createProvider({ ...custom, baseUrl: custom.baseUrl + "?version=1", apiKey: "stored-secret" });
  const req = { baseUrl: custom.baseUrl, providerId: "lab", protocol: custom.protocol };
  expect(await settings.discoverProviderModels(req)).toEqual({ models: ["a", "b"] });
  expect(requests[0]?.url).toBe(custom.baseUrl + "/models?version=1");
  expect(requests[0]?.headers.get("authorization")).toBe("Bearer stored-secret");
  for (const baseUrl of ["https://other.invalid", "https://lab.invalid/another-path"]) {
    await expect(settings.discoverProviderModels({ ...req, baseUrl })).rejects.toThrow("configured endpoint");
  }
  expect(requests).toHaveLength(1);
  await settings.discoverProviderModels({ protocol: "anthropic-messages", baseUrl: "http://localhost:3000/proxy", apiKey: "explicit-key" });
  expect(requests[1]?.url).toBe("http://localhost:3000/proxy/v1/models");
  expect(requests[1]?.headers.get("x-api-key")).toBe("explicit-key");
  expect(requests[1]?.headers.get("anthropic-version")).toBe("2023-06-01");
  responses.push(new Response("x".repeat(1024 * 1024 + 1)), Response.json({ data: [{ id: "stored-secret" }] }), new Response("stored-secret", { status: 401 }));
  for (let i = 0; i < 3; i++) await expect(settings.discoverProviderModels(req)).rejects.toThrow("invalid or unsuccessful");
});

test("discovery cancels a stalled response body when the request is aborted", async () => {
  const controller = new AbortController();
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  let cancelled = false;
  const settings = await fixture({}, (async () => new Response(new ReadableStream({
    pull() { started(); },
    cancel() { cancelled = true; },
  }))) as unknown as typeof fetch);
  const discovered = settings.discoverProviderModels({ baseUrl: custom.baseUrl, protocol: custom.protocol }, controller.signal);
  await reading;
  controller.abort();
  await expect(discovered).rejects.toThrow();
  expect(cancelled).toBe(true);
});

test("a hand-edited providers.json that no longer parses leaves built-in providers and the catalog usable", async () => {
  const settings = await fixture();
  await writeFile(settings.configPath, "[{ \"id\": \"lab\", ");
  const result = await settings.listProviders();
  expect(result.configError).toContain("providers.json");
  expect(result.providers.every((p) => p.kind === "builtin")).toBe(true);
  await settings.setProviderCredential("kimi", "kimi-secret-5678");
  expect((await settings.listProviders()).providers.find((p) => p.id === "kimi")?.credential).toEqual({ configured: true, source: "auth-file", hint: "5678" });
  await expect(settings.createProvider(custom)).rejects.toThrow("providers.json");
  expect(await readFile(settings.configPath, "utf8")).toBe("[{ \"id\": \"lab\", ");
  const catalog = listModelCatalog(undefined, { customProviders: readCustomProvidersLeniently(settings.configPath) });
  expect(catalog.length).toBeGreaterThan(0);
  expect(catalog.every((model) => Object.hasOwn(BUILTIN_PROVIDERS, model.provider))).toBe(true);
});
