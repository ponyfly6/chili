import { expect, test } from "bun:test";
import {
  defaultModelCandidates,
  defaultOpenAICodexSelection,
  filterModelCandidates,
  findExactModelSelection,
  modelAuthLabel,
  modelSupportsImages,
  modelSupportsReasoning,
  modelSupportsServiceTier,
  parseModelCommand,
  safeEndpointHost,
  unregisteredModelFooterTag,
  unregisteredModelPickerNotice,
  unregisteredModelWarningText,
} from "./model-state.js";

test("model search ranks relevant results and keeps ChatGPT and Api variants together", () => {
  const candidates = [
    { provider: "codex-api", providerDisplayName: "Api", model: "gpt-6-luna" },
    { provider: "openai-codex", providerDisplayName: "ChatGPT", model: "gpt-6-luna" },
    { provider: "codex-api", providerDisplayName: "Api", model: "gpt-6.2-sol", default: true },
    { provider: "openai-codex", providerDisplayName: "ChatGPT", model: "gpt-6.2-sol", default: true },
  ];
  const current = { provider: "openai-codex", model: "gpt-6.2-sol" };

  expect(filterModelCandidates(candidates, "gpt-6", current).map(({ provider, model }) => `${model}:${provider}`)).toEqual([
    "gpt-6.2-sol:openai-codex",
    "gpt-6.2-sol:codex-api",
    "gpt-6-luna:openai-codex",
    "gpt-6-luna:codex-api",
  ]);
  expect(filterModelCandidates(candidates, "luna", current).map(({ model }) => model)).toEqual([
    "gpt-6-luna",
    "gpt-6-luna",
  ]);
  expect(filterModelCandidates(candidates, "chatgpt", current).every(({ provider }) => provider === "openai-codex")).toBe(true);
  expect(filterModelCandidates(candidates, "api", current).every(({ provider }) => provider === "codex-api")).toBe(true);
});

test("model search does not fuzzy-match across unrelated field boundaries", () => {
  const candidates = [{ provider: "beta", model: "alpha" }];

  expect(filterModelCandidates(candidates, "apt", undefined)).toEqual([]);
});

test("model ordering keeps same-name providers adjacent when their default flags differ", () => {
  const ordered = filterModelCandidates([
    { provider: "openai-codex", model: "alpha", default: true },
    { provider: "codex-api", model: "alpha" },
    { provider: "other", model: "zeta", default: true },
  ], "", undefined);

  expect(ordered.map(({ provider, model }) => `${model}:${provider}`)).toEqual([
    "alpha:openai-codex",
    "alpha:codex-api",
    "zeta:other",
  ]);

  expect(filterModelCandidates([
    { provider: "codex-api", model: "gpt-6.2-sol", default: true },
    { provider: "openai-codex", model: "gpt-6.2-sol" },
  ], "", { provider: "openai-codex", model: "gpt-6.2-sol" })[0]?.provider).toBe("openai-codex");
});

test("built-in model capabilities distinguish reasoning output from configurable controls", () => {
  const candidates = defaultModelCandidates();
  const minimax = { provider: "minimax", model: "MiniMax-M3.1-Flash-Preview" };
  const codex = { provider: "openai-codex", model: "gpt-6.2-sol" };
  const grok = { provider: "xai", model: "grok-4.7" };

  expect(modelSupportsReasoning(minimax, candidates)).toBe(true);
  expect(modelSupportsServiceTier(minimax, candidates)).toBe(false);
  expect(modelSupportsReasoning(codex, candidates)).toBe(true);
  expect(modelSupportsServiceTier(codex, candidates)).toBe(true);
  expect(modelSupportsReasoning(grok, candidates)).toBe(true);
  expect(modelSupportsImages(grok, candidates)).toBe(true);
  expect(modelSupportsServiceTier(grok, candidates)).toBe(false);
});

test("built-in picker exposes only current model generations", () => {
  const candidates = defaultModelCandidates();
  const models = candidates.map(({ provider, model }) => `${provider}/${model}`);
  expect(defaultOpenAICodexSelection()).toEqual({ provider: "openai-codex", model: "gpt-6.2-sol" });
  for (const provider of ["openai", "openai-codex", "codex-api"]) {
    expect(candidates.filter((entry) => entry.provider === provider).map((entry) => entry.model))
      .toEqual(["gpt-6.2-sol", "gpt-6-luna", "gpt-6.2-astra"]);
  }
  expect(models).toContain("minimax/MiniMax-M3.1-Flash-Preview");
  expect(models).toContain("minimax/MiniMax-M3.1-Flash");
  expect(models).toContain("kimi/kimi-k3");
  expect(models).toContain("zai/glm-5.3");
  expect(models).toContain("xai/grok-4.7");
  expect(models).not.toContain("xai/grok-4.6");
  expect(models.some((entry) => entry.includes("gpt-5.5"))).toBe(false);
  expect(models).not.toContain("minimax/MiniMax-M2.7");
  expect(models).not.toContain("minimax/MiniMax-M3[1m]");
  expect(models).not.toContain("kimi/kimi-k2.6");
  expect(models).not.toContain("zai/glm-5.2");
});

test("retired GPT references cannot select a model", () => {
  const candidates = defaultModelCandidates();
  for (const provider of ["codex", "codex-api", "openai"]) {
    for (const id of ["gpt-5.6", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol"]) {
      expect(findExactModelSelection(`${provider}/${id}`, candidates)).toBeUndefined();
      expect(parseModelCommand(`${provider}/${id}:high`, candidates).selection).toBeUndefined();
    }
  }
});

test("Grok aliases select xAI and expose image and reasoning controls", () => {
  const candidates = defaultModelCandidates();
  const grok = candidates.find(({ provider, model }) => provider === "xai" && model === "grok-4.7");

  expect(parseModelCommand("grok", candidates)).toEqual({
    selection: { provider: "xai", model: "grok-4.7" },
  });
  expect(findExactModelSelection("grok/grok-4.7", candidates)).toEqual({
    provider: "xai",
    model: "grok-4.7",
  });
  expect(findExactModelSelection("x.ai/grok-4.7", candidates)).toEqual({
    provider: "xai",
    model: "grok-4.7",
  });
  expect(grok?.inputCapabilities).toEqual(["text", "image"]);
  expect(grok?.reasoningLevels).toEqual(["low", "medium", "high", "xhigh"]);
});

test("vendor commands and search use the same aliases as Host routing", () => {
  const candidates = defaultModelCandidates();
  const aliases = [
    ["qwen", "alibaba"], ["dashscope", "alibaba"], ["aliyun", "alibaba"],
    ["ark", "doubao"], ["volcengine", "doubao"], ["bytedance", "doubao"],
    ["moonshot", "kimi"], ["glm", "zai"], ["z.ai", "zai"],
    ["bigmodel", "zhipu"], ["智谱", "zhipu"],
  ] as const;
  for (const [alias, provider] of aliases) {
    const selected = candidates.find((model) => model.provider === provider && model.default);
    expect(selected).toBeDefined();
    const selection = { provider, model: selected!.model };
    expect(parseModelCommand(alias, candidates)).toEqual({ selection });
    expect(parseModelCommand(`${alias}/${selected!.model}:high`, candidates)).toEqual({ selection, reasoningLevel: "high" });
    expect(filterModelCandidates(candidates, alias, undefined).some((model) => model.provider === provider)).toBe(true);
  }
});

test("official APIs remain distinct selectable connections in the picker", () => {
  const candidates = defaultModelCandidates();
  for (const provider of ["openai", "anthropic", "openai-codex", "codex-api"]) {
    const selected = candidates.find((model) => model.provider === provider && model.default);
    expect(selected).toBeDefined();
    expect(parseModelCommand(provider, candidates)).toEqual({ selection: { provider, model: selected!.model } });
    expect(findExactModelSelection(`${provider}/${selected!.model}`, candidates)).toEqual({ provider, model: selected!.model });
  }
  expect(findExactModelSelection("gpt-6.2-sol", candidates)).toBeUndefined();
  expect(parseModelCommand("openai/gpt-unsupported", candidates)).toEqual({ query: "openai/gpt-unsupported" });
});

test("unknown custom models retain the legacy reasoning fallback without claiming fast service", () => {
  const selection = { provider: "custom", model: "future-model" };

  expect(modelSupportsReasoning(selection, [])).toBe(true);
  expect(modelSupportsServiceTier(selection, [])).toBe(false);
});

test("endpoint display keeps only a safe HTTP host", () => {
  expect(safeEndpointHost("https://user:secret@gateway.example:8443/v1/responses?api_key=hidden#fragment"))
    .toBe("gateway.example:8443");
  expect(safeEndpointHost("chatgpt.com/backend-api")).toBe("chatgpt.com");
  expect(safeEndpointHost("file:///tmp/provider-token")).toBeUndefined();
  expect(safeEndpointHost("not a valid endpoint")).toBeUndefined();
});

test("auth sources have user-facing connection labels", () => {
  expect(modelAuthLabel("oauth")).toBe("ChatGPT OAuth");
  expect(modelAuthLabel("environment")).toBe("API key");
  expect(modelAuthLabel("api_key")).toBe("API key");
  expect(modelAuthLabel("none")).toBe("not configured");
  expect(modelAuthLabel(undefined)).toBe("unknown");
});

test("unregistered models disable unverified capabilities and format explicit fallback warnings", () => {
  const selection = { provider: "minimax", model: "MiniMax-M3.1-Flsh" };
  const candidates = defaultModelCandidates();
  const effectiveLimits = { requestMaxOutputTokens: 4096, inputCapabilities: ["text"] };

  expect(modelSupportsReasoning(selection, candidates, "unregistered")).toBe(false);
  expect(modelSupportsImages(selection, candidates, effectiveLimits, "unregistered")).toBe(false);
  expect(unregisteredModelFooterTag("unregistered", 4096)).toBe("unlisted (4096 cap)");
  expect(unregisteredModelFooterTag("catalog", 131072)).toBeUndefined();
  expect(unregisteredModelWarningText({
    modelSelection: selection,
    modelOrigin: "unregistered",
    effectiveLimits,
    suggestedModel: { provider: "minimax", model: "MiniMax-M3.1-Flash" },
  })).toBe(
    "minimax/MiniMax-M3.1-Flsh is not in Chili's model catalog. Using fallback limits (4096 max output, text only). Did you mean minimax/MiniMax-M3.1-Flash? Use /model to switch.",
  );
  expect(unregisteredModelPickerNotice({
    modelSelection: selection,
    modelOrigin: "unregistered",
    effectiveLimits,
    suggestedModel: { provider: "minimax", model: "MiniMax-M3.1-Flash" },
  })).toBe("Current  minimax/MiniMax-M3.1-Flsh (unlisted · 4096 max output · try MiniMax-M3.1-Flash)");
});
