import { expect, test } from "bun:test";
import type { CustomProviderDefinition, RuntimeProviderControl, RuntimeProviderList } from "@chili/protocol";
import { HttpRuntimeClient } from "@chili/sdk";
import { ObservableEventStore, SqliteEventStore } from "@chili/store";
import { createRuntimeHttpHandler, type RuntimeHttpService } from "./runtime-http.js";

test("HTTP and SDK round-trip all provider settings routes with validated bodies and responses", async () => {
  const calls: unknown[] = [];
  const definition: CustomProviderDefinition = {
    id: "local", displayName: "Local", protocol: "openai-responses", baseUrl: "http://localhost:8000/v1", models: [{ id: "test" }],
  };
  const listed: RuntimeProviderList = { authPath: "/home/auth.json", configPath: "/home/providers.json",
    providers: [{ kind: "custom", id: "local", displayName: "Local", auth: "api-key", protocol: definition.protocol, models: definition.models,
      credential: { configured: false }, endpoint: definition.baseUrl, modelCount: 1, availableModelCount: 0 }] };
  const control: RuntimeProviderControl = {
    listProviders: async () => listed,
    createProvider: async (value) => { calls.push(["create", value]); },
    updateProvider: async (value) => { calls.push(["update", value]); },
    deleteProvider: async (id) => { calls.push(["delete", id]); },
    setProviderCredential: async (id, key) => { calls.push(["save", id, key]); },
    deleteProviderCredential: async (id) => { calls.push(["clear", id]); },
    discoverProviderModels: async (value) => { calls.push(["discover", value]); return { models: ["a"] }; },
  };
  const store = new SqliteEventStore(":memory:");
  const service = { providers: control } as RuntimeHttpService;
  const handle = createRuntimeHttpHandler({ service, store: new ObservableEventStore(store), authToken: "sidecar" });
  const baseUrl = "http://localhost";
  const client = new HttpRuntimeClient({ baseUrl, authToken: "sidecar", fetch: ((url, init) => handle(new Request(url, init))) as typeof fetch });
  try {
    expect(await client.listProviders()).toEqual(listed);
    await client.createProvider({ ...definition, apiKey: " fixture " });
    await client.updateProvider(definition);
    await client.setProviderCredential({ id: "local", apiKey: " another " });
    const discovery = { protocol: definition.protocol, baseUrl: definition.baseUrl, providerId: "local" };
    expect(await client.discoverProviderModels(discovery)).toEqual({ models: ["a"] });
    await client.deleteProviderCredential({ id: "local" });
    await client.deleteProvider({ id: "local" });
    expect(calls).toEqual([["create", { ...definition, apiKey: "fixture" }], ["update", definition], ["save", "local", "another"],
      ["discover", discovery], ["clear", "local"], ["delete", "local"]]);

    expect((await handle(new Request(baseUrl + "/providers"))).status).toBe(401);
    for (const [method, path, body] of [
      ["POST", "/providers", { ...definition, baseUrl: "https://user:pass@test/" }],
      ["POST", "/providers", { ...definition, baseUrl: "https://test/#private" }],
      ["POST", "/providers", { ...definition, models: [{ id: "a", contextWindowTokens: -1 }] }],
      ["POST", "/providers", { ...definition, models: [{ id: "a", apiKey: "private" }] }],
      ["PUT", "/providers/local", { ...definition, id: "other" }],
      ["PUT", "/providers/local", { ...definition, apiKey: "private" }],
      ["PUT", "/providers/local/credential", { apiKey: "private\n" }],
      ["DELETE", "/providers/%2F", undefined],
      ["POST", "/providers/discover-models", { ...discovery, protocol: "unsupported" }],
    ] as const) {
      const response = await handle(new Request(baseUrl + path, { method, headers: { authorization: "Bearer sidecar", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("private");
    }
    expect(calls).toHaveLength(6);
    expect(() => client.setProviderCredential({ id: "local", apiKey: " " })).toThrow();
    const invalid = new HttpRuntimeClient({ baseUrl, fetch: (async () => Response.json({
      ...listed, providers: [{ ...listed.providers[0], credential: { configured: true, hint: "too-long" } }],
      models: [false],
    })) as unknown as typeof fetch });
    await expect(invalid.listProviders()).rejects.toThrow("hint");
    await expect(invalid.discoverProviderModels(discovery)).rejects.toThrow("models");
    await expect(invalid.createProvider(definition)).rejects.toThrow("empty provider mutation response");
  } finally { store.close(); }
});
