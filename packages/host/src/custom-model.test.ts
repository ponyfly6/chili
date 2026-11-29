import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { customProviderConfigPath, FileAuthStorage, ProviderSettings } from "@chili/providers";
import { createHostModel } from "./model.js";
import type { CustomProviderDefinition, SessionId, TurnId } from "@chili/protocol";
import { createHostMcpRuntime } from "./mcp-control.js";
import { createChiliHost } from "./host.js";

function sse(events: unknown[]): Response {
  return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
}

test("a running host selects custom models per session and streams each protocol using the current endpoint and key", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-custom-turn-"));
  const host = await createChiliHost({ cwd: root, chiliHome: join(root, "profile"), mcpConnectMode: "manual",
    mcpRuntimeFactory: (options, commands) => createHostMcpRuntime({
      ...options, createClient: () => { throw new Error("No MCP servers in this fixture"); },
    }, commands),
  });
  const settings = host.service.providers!;
  const calls: { url: string; key: string | null; model: string }[] = [];
  const mocked = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
    const headers = new Headers(init?.headers);
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    calls.push({ url: String(url), key: headers.get("x-api-key") ?? headers.get("authorization"), model });
    if (String(url).endsWith("/v1/messages")) {
      const events = [
        { type: "message_start", message: { id: "msg", role: "assistant", model } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
        { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" },
      ];
      return new Response(events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
    }
    if (String(url).endsWith("/responses")) {
      const item = { id: "message_test", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "hello" }] };
      return sse([{ type: "response.created", response: { id: "r", model } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "hello" },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: "r", model, status: "completed", output: [item] } }]);
    }
    return sse([{ id: "chat", model, choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }] }]);
  }) as typeof fetch);
  try {
    const { sessionId } = await host.service.createSession();
    await host.service.renameSession(sessionId, "Custom model routing");
    const definition: CustomProviderDefinition = {
      id: "custom-local", displayName: "Local", protocol: "openai-chat-completions", baseUrl: "https://one.invalid/gateway",
      models: [{ id: "org/model", displayName: "Model", reasoning: false, inputCapabilities: ["text", "image"], contextWindowTokens: 64000 }],
    };
    const catalog = () => host.service.listModels({ provider: definition.id });
    expect(await catalog()).toEqual([]);
    await settings.createProvider(definition);
    expect(await catalog()).toMatchObject([{ available: false, model: "org/model", contextWindowTokens: 64000, inputCapabilities: ["text", "image"] }]);
    await host.service.setModel({ sessionId, modelSelection: { provider: definition.id, model: "org/model" } });
    for (const [protocol, baseUrl, key] of [
      ["openai-chat-completions", definition.baseUrl, "first"],
      ["openai-responses", "https://two.invalid/proxy/v1", "second"],
      ["anthropic-messages", "https://three.invalid/proxy", "third"],
    ] as const) {
      await settings.updateProvider({ ...definition, protocol, baseUrl });
      await settings.setProviderCredential(definition.id, key);
      expect(await catalog()).toMatchObject([{ available: true, authSource: "api_key" }]);
      const result = await host.service.submitPrompt({ sessionId, text: "Hello" });
      if (result.status === "failed") throw result.error;
      expect(result.status).toBe("completed");
      expect((await host.events.messages(sessionId)).at(-1)?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "hello" }));
    }
    expect(calls).toEqual([
      { url: "https://one.invalid/gateway/chat/completions", key: "Bearer first", model: "org/model" },
      { url: "https://two.invalid/proxy/v1/responses", key: "Bearer second", model: "org/model" },
      { url: "https://three.invalid/proxy/v1/messages", key: "third", model: "org/model" },
    ]);
    await settings.deleteProviderCredential(definition.id);
    expect(await catalog()).toMatchObject([{ available: false }]);
    const disconnected = await host.service.submitPrompt({ sessionId, text: "Disconnected" });
    expect(disconnected.status).toBe("failed");
    expect(calls).toHaveLength(3);
    await settings.deleteProvider(definition.id);
    expect(await catalog()).toEqual([]);
  } finally {
    mocked.mockRestore();
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("built-in catalog and routing follow stored key changes and continue to prefer environment credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-builtin-credentials-"));
  const storage = new FileAuthStorage(join(root, "auth.json"));
  const env: Record<string, string> = { CODEX_API_BASE_URL: "https://gateway.invalid/v1" };
  const settings = new ProviderSettings(storage, customProviderConfigPath(root), env);
  const authorization: (string | null)[] = [];
  const router = await createHostModel("codex-api", { env, authStorage: storage, configPath: settings.configPath, fetch: (async (_url, init) => {
    authorization.push(new Headers(init?.headers).get("authorization"));
    return sse([{ type: "response.completed", response: { id: "test", status: "completed" } }]);
  }) as typeof fetch });
  const catalog = async () => (await router.listModels?.())?.find((model) => model.provider === "codex-api");
  const turn = async () => {
    for await (const event of router.stream({ sessionId: "s" as SessionId, turnId: "t" as TurnId, messages: [], tools: [], system: [] })) {
      if (event.type === "error") throw event.error;
    }
  };
  try {
    expect(await catalog()).toMatchObject({ available: false });
    for (const apiKey of ["first-key", "second-key"]) {
      await settings.setProviderCredential("codex-api", apiKey);
      expect(await catalog()).toMatchObject({ available: true, authSource: "api_key" });
      await turn();
    }
    env.CODEX_API_KEY = "env-key";
    await settings.deleteProviderCredential("codex-api");
    expect(await catalog()).toMatchObject({ available: true, authSource: "environment" });
    await turn();
    delete env.CODEX_API_KEY;
    expect(await catalog()).toMatchObject({ available: false });
    await expect(turn()).rejects.toThrow("CODEX_API_KEY");
    expect(authorization).toEqual(["Bearer first-key", "Bearer second-key", "Bearer env-key"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
