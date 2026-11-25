const retiredIds = new Map<string, readonly string[]>([
  ["anthropic", ["claude-haiku-4-5", "claude-haiku-4-5-20251001"]],
  ["kimi", ["kimi-k2.7-code", "kimi-k2.7-code-highspeed"]],
  ["minimax", ["minimax-m3", "minimax-m3[1m]"]],
  ["xai", ["grok-4.6"]],
]);

const openAIProviders = new Set(["openai", "openai-codex", "codex-api"]);
const supersededOpenAIIds = new Set(["gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol"]);

/** Saved selections for these IDs move to the default on the same OpenAI connection. */
export function isSupersededOpenAIModel(provider: string | undefined, model: string): boolean {
  const source = provider?.trim().toLowerCase();
  return (!source || openAIProviders.has(source)) && supersededOpenAIIds.has(model.trim().toLowerCase());
}

export function isRetiredModel(provider: string | undefined, model: string): boolean {
  const id = model.trim().toLowerCase();
  const source = provider?.trim().toLowerCase();
  if (!source || openAIProviders.has(source)) {
    if (supersededOpenAIIds.has(id) || /^gpt-5(?:[.-]|$)/u.test(id)) return true;
  }
  return source ? retiredIds.get(source)?.includes(id) === true : Array.from(retiredIds.values()).some((ids) => ids.includes(id));
}

export function requireActiveModel(provider: string, model: string): string {
  if (isRetiredModel(provider, model)) throw new Error(`Unsupported ${provider} model "${model}". Select a current model.`);
  return model;
}
