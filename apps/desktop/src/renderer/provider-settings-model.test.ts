import { describe, expect, test } from "bun:test";
import type { RuntimeProvider } from "@chili/protocol";
import {
  addModelIds, canEditCredential, canRemoveCredential, credentialView, draftFromProvider, emptyCustomProviderDraft, endpointLabel, friendlyProviderError,
  groupProviders, providerFromDraft, providerIdFromName, splitModelIds, validateCustomProviderDraft,
} from "./provider-settings-model.js";

const base = { endpoint: "https://api.deepseek.com/v1", modelCount: 3, availableModelCount: 3 } as const;
const stored: RuntimeProvider = { ...base, id: "deepseek", displayName: "DeepSeek", kind: "builtin", auth: "api-key",
  credential: { configured: true, source: "auth-file", hint: "abcd" } };
const env: RuntimeProvider = { ...base, id: "kimi", displayName: "Kimi", kind: "builtin", auth: "api-key", credential: { configured: true, source: "environment" } };
const missing: RuntimeProvider = { ...base, id: "zai", displayName: "Z.ai", kind: "builtin", auth: "api-key", credential: { configured: false }, availableModelCount: 0 };
const chatgpt: RuntimeProvider = { ...base, id: "openai-codex", displayName: "ChatGPT", kind: "builtin", auth: "oauth", credential: { configured: true, source: "oauth" } };
const custom: Extract<RuntimeProvider, { kind: "custom" }> = { id: "lab", displayName: "Lab", kind: "custom", auth: "api-key", protocol: "anthropic-messages",
  endpoint: "https://lab.example/gateway", modelCount: 1, availableModelCount: 1, credential: { configured: false },
  models: [{ id: "lab-large", contextWindowTokens: 200_000, inputCapabilities: ["text", "image"] }] };

describe("provider settings model", () => {
  test("groups connected built-ins, unconnected built-ins and custom endpoints", () => {
    const endpointless: RuntimeProvider = { ...missing, id: "codex-api", displayName: "Api", endpoint: null };
    const groups = groupProviders([missing, stored, custom, chatgpt, env, endpointless]);
    expect(groups.connected.map((provider) => provider.id)).toEqual(["deepseek", "openai-codex", "kimi"]);
    expect(groups.available.map((provider) => provider.id)).toEqual(["zai"]);
    expect(groups.custom.map((provider) => provider.id)).toEqual(["lab"]);
  });

  test("describes credentials without exposing more than the stored hint", () => {
    expect(credentialView(stored)).toEqual({ kind: "key", label: "密钥 ••••abcd" });
    expect(credentialView(env)).toEqual({ kind: "environment", label: "来自环境变量" });
    expect(credentialView(missing)).toEqual({ kind: "missing", label: "未配置密钥" });
    expect(credentialView(chatgpt)).toEqual({ kind: "oauth", label: "已登录" });
    expect(credentialView({ ...chatgpt, credential: { configured: false } })).toEqual({ kind: "missing", label: "未登录" });
  });

  test("never offers to replace an OAuth login or an environment key", () => {
    expect([stored, env, missing, chatgpt].map(canEditCredential)).toEqual([true, false, true, false]);
    expect([stored, env, missing, chatgpt].map(canRemoveCredential)).toEqual([true, false, false, false]);
  });

  test("derives unique slugs from names and splits pasted model lists", () => {
    expect(providerIdFromName("My Gateway (EU)", new Set())).toBe("my-gateway-eu");
    expect(providerIdFromName("My Gateway", new Set(["my-gateway", "my-gateway-2"]))).toBe("my-gateway-3");
    expect(providerIdFromName("公司网关", new Set())).toBe("custom");
    expect(splitModelIds("gpt-a, gpt-b\nclaude-c，qwen-d  ")).toEqual(["gpt-a", "gpt-b", "claude-c", "qwen-d"]);
    expect(addModelIds(["a"], ["b", "a", "c"])).toEqual(["a", "b", "c"]);
  });

  test("validates the endpoint form before anything is saved", () => {
    const taken = new Set(["deepseek", "lab"]);
    expect(validateCustomProviderDraft(emptyCustomProviderDraft(), taken, true)).toEqual({
      displayName: "请填写名称。", id: "只能使用小写字母、数字和连字符。", baseUrl: "请填写以 https:// 或 http:// 开头的地址。", models: "至少添加一个模型。",
    });
    const draft = { ...emptyCustomProviderDraft(), displayName: "Lab", id: "lab", baseUrl: "https://user:pw@lab.example/v1", models: ["m"] };
    expect(validateCustomProviderDraft(draft, taken, true)).toEqual({ id: "这个标识已被使用。", baseUrl: "地址中不要包含账号或 # 片段，密钥请填在下方。" });
    expect(validateCustomProviderDraft({ ...draft, baseUrl: "http://127.0.0.1:11434/v1" }, taken, false)).toEqual({});
  });

  test("keeps existing model capabilities when an endpoint is edited and sends a key only when one was typed", () => {
    const draft = draftFromProvider(custom);
    expect(draft).toMatchObject({ id: "lab", protocol: "anthropic-messages", baseUrl: "https://lab.example/gateway", apiKey: "", models: ["lab-large"] });
    expect(providerFromDraft({ ...draft, models: ["lab-large", "lab-small"] }, custom.models)).toEqual({
      id: "lab", displayName: "Lab", protocol: "anthropic-messages", baseUrl: "https://lab.example/gateway",
      models: [custom.models[0]!, { id: "lab-small" }],
    });
    expect(providerFromDraft({ ...draft, apiKey: "  sk-new  " }).apiKey).toBe("sk-new");
  });

  test("shows endpoints as host and path", () => {
    expect(endpointLabel("https://api.deepseek.com/v1/")).toBe("api.deepseek.com/v1");
    expect(endpointLabel("https://api.minimaxi.com")).toBe("api.minimaxi.com");
    expect(endpointLabel(null)).toBeUndefined();
  });
});

test("provider errors drop the IPC prefix and read as actions", () => {
  expect(friendlyProviderError("Error invoking remote method 'chili:desktop:invoke': TypeError: API key changes cannot modify a stored OAuth credential"))
    .toBe("这个服务商使用账号登录，不能用密钥覆盖或移除。");
  expect(friendlyProviderError("Error invoking remote method 'chili:desktop:invoke': Error: Endpoint returned an invalid or unsuccessful model listing"))
    .toBe("接口没有返回有效的模型列表，请检查地址、协议和密钥。");
  expect(friendlyProviderError("Error: something new")).toBe("something new");
});
