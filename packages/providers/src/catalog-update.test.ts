import { expect, test } from "bun:test";
import type { Message, MessageId, PartId, SessionId, TimestampMs } from "@chili/protocol";
import { createKimiModel } from "./vendors/kimi/provider.js";
import { createMiniMaxM3Model } from "./vendors/minimax/provider.js";
import { findKnownModel, listKnownModels } from "./models.js";
import { resolveChatCompletionsCompatibility } from "./protocols/compat.js";
import { resolveModelSelectionPattern } from "./model-selection.js";
import type { BuiltinProviderId } from "./provider-definition.js";
import { createRegisteredProviderModel, resolveProviderModelOptions } from "./provider-registry.js";
import type { ChiliModel, ModelStreamInput, ReasoningLevel } from "./types.js";

function message(role: Message["role"], content: "image" | "reasoning"): Message {
  const base = { id: "part_catalog" as PartId, messageId: "msg_catalog" as MessageId, sessionId: "session_catalog" as SessionId };
  return {
    id: base.messageId, sessionId: base.sessionId, role, createdAt: 1 as TimestampMs,
    parts: content === "image"
      ? [{ ...base, type: "image", data: "aW1hZ2U=", mimeType: "image/png" }]
      : [{ ...base, type: "reasoning", text: "prior reasoning" }],
  };
}

function transport(capture: (body: Record<string, unknown>) => void): typeof fetch {
  return (async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    capture(body);
    return new URL(String(_url)).pathname.endsWith("/responses")
      ? new Response(`data: ${JSON.stringify({ type: "response.completed", response: {
        id: "response_catalog", status: "completed", output: [],
      } })}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : Response.json({ id: "chat_catalog", choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] });
  }) as typeof fetch;
}

async function consume(model: ChiliModel, input: ModelStreamInput): Promise<void> {
  const events = [];
  for await (const event of model.stream(input)) events.push(event);
  expect(events.at(-1)?.type).toBe("finish");
}

const visionModels: readonly [BuiltinProviderId, string][] = [
  ["deepseek", "deepseek-flash"], ["deepseek", "deepseek-v4-flash"],
  ["zai", "glm-5.3-flash"], ["zai", "glm-5.3-flashx"],
  ["xai", "grok-4.7"], ["minimax", "MiniMax-M3.1-Flash-Preview"], ["minimax", "MiniMax-M3.1-Flash"],
];

for (const [provider, model] of visionModels) {
  test(`${model} is selectable and sends images through its registered adapter`, async () => {
    let sent: Record<string, unknown> = {};
    const selection = resolveModelSelectionPattern(`${provider}/${model}`, listKnownModels());
    expect(selection?.selection).toMatchObject({ provider, model });
    const options = resolveProviderModelOptions(provider, {
      env: {}, model, apiKey: "fake-catalog-key", fetch: transport((body) => { sent = body; }),
    }, { reasoningLevel: "ultra" });
    await consume(createRegisteredProviderModel(provider, options), {
      messages: [message("user", "image")],
      tools: [{ name: "inspect", description: "Inspect", inputSchema: { type: "object" } }],
    });
    expect(sent.model).toBe(model);
    if (["deepseek", "xai", "minimax"].includes(provider)) {
      expect(sent.input).toEqual([{ role: "user", content: [
        { type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" },
      ] }]);
      expect(sent).not.toHaveProperty("messages");
    } else {
      expect(sent.messages).toEqual([{ role: "user", content: [
        { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
      ] }]);
    }
    if (provider === "zai") {
      expect(sent).toMatchObject({ thinking: { type: "enabled", clear_thinking: false }, reasoning_effort: "max", tool_stream: true });
    }
    if (provider === "deepseek") expect(sent.reasoning).toEqual({ effort: "max" });
    if (provider === "xai") expect(sent.reasoning).toEqual({ effort: "xhigh" });
    if (provider === "minimax") expect(sent.reasoning).toEqual({ effort: "max" });
  });
}

test("text-only DeepSeek Pro and GLM flagship still reject image input before dispatch", async () => {
  for (const [provider, model] of [["deepseek", "deepseek-v4-pro"], ["zai", "glm-5.3"]] as const) {
    let calls = 0;
    const options = resolveProviderModelOptions(provider, { env: {}, model, apiKey: "fake-key", fetch: transport(() => { calls += 1; }) });
    await expect(consume(createRegisteredProviderModel(provider, options), { messages: [message("user", "image")] })).rejects.toThrow("does not support image input");
    expect(calls).toBe(0);
  }
});

test("MiniMax M3.1 Flash models map per-request effort and keep omitted effort at the server default", async () => {
  for (const selectedModel of ["MiniMax-M3.1-Flash-Preview", "MiniMax-M3.1-Flash"]) {
    const bodies: Record<string, unknown>[] = [];
    const model = createMiniMaxM3Model({ env: {}, model: selectedModel, apiKey: "fake-key", fetch: transport((body) => bodies.push(body)) });
    await consume(model, { messages: [] });
    expect(bodies[0]).not.toHaveProperty("reasoning");
    expect(bodies[0]?.max_output_tokens).toBe(131072);
    const levels: readonly [ReasoningLevel, string][] = [["off", "low"], ["medium", "medium"], ["xhigh", "xhigh"], ["ultra", "max"]];
    for (const [reasoning, expected] of levels) {
      await consume(model, { messages: [], reasoning });
      expect(bodies.at(-1)).toMatchObject({ reasoning: { effort: expected } });
    }
    const configured = createMiniMaxM3Model({ env: {}, model: selectedModel, apiKey: "fake-key", reasoningEffort: "max", fetch: transport((body) => bodies.push(body)) });
    await consume(configured, { messages: [], reasoning: "off" });
    expect(bodies.at(-1)).toMatchObject({ reasoning: { effort: "low" } });
    expect(bodies.at(-1)).not.toHaveProperty("output_config");
  }
});

test("generic Chat Completions detection agrees with the new model contracts", () => {
  expect(resolveChatCompletionsCompatibility({ provider: "xai", model: "grok-4.7" })).toMatchObject({ supportsReasoningEffort: true, reasoningEffortMap: { ultra: "xhigh" } });
});

test("reference prices distinguish currencies and do not invent preview pricing or output limits", () => {
  expect(findKnownModel("kimi", "kimi-k3")?.cost).toMatchObject({ currency: "CNY", input: 20, cacheWrite: 20 });
  expect(findKnownModel("deepseek", "deepseek-flash")?.cost?.notes).toContain("peak");
  expect(findKnownModel("xai", "grok-4.7")?.cost?.notes).toContain("200K");
  expect(findKnownModel("minimax", "MiniMax-M3.1-Flash-Preview")).not.toHaveProperty("cost");
  for (const [provider, model] of [["minimax", "MiniMax-M3.1-Flash-Preview"], ["minimax", "MiniMax-M3.1-Flash"], ["xai", "grok-4.7"]] as const) {
    expect(findKnownModel(provider, model)).not.toHaveProperty("maxOutputTokens");
  }
  expect(findKnownModel("minimax", "MiniMax-M3.1-Flash")).not.toHaveProperty("cost");
});

test("retired model IDs cannot re-enter through fuzzy matching or custom provider settings", () => {
  const retired: [BuiltinProviderId, string][] = [
    ["anthropic", "claude-haiku-4-5-20251001"], ["kimi", "kimi-k2.7-code-highspeed"],
    ["minimax", "MiniMax-M3"], ["xai", "grok-4.6"], ["openai", "gpt-5.6"],
    ["codex-api", "gpt-5.6-sol"], ["openai-codex", "gpt-5.6-terra"],
  ];
  for (const [provider, model] of retired) {
    expect(resolveModelSelectionPattern(model, listKnownModels(), { defaultProvider: provider, allowCustomModel: true })).toEqual({});
    expect(() => createRegisteredProviderModel(provider, resolveProviderModelOptions(provider, {
      env: {}, model, ...(provider === "openai-codex" ? {} : { apiKey: "test", baseUrl: "https://gateway.test/v1" }),
    }))).toThrow("Unsupported");
  }
});
