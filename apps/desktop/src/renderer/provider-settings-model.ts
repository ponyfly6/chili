import type { CreateProviderRequest, CustomProviderModel, CustomProviderProtocol, RuntimeProvider } from "@chili/protocol";

export const CUSTOM_PROTOCOLS: readonly { id: CustomProviderProtocol; label: string; hint: string }[] = [
  { id: "openai-chat-completions", label: "OpenAI 兼容", hint: "Chat Completions，大多数网关与本地模型" },
  { id: "openai-responses", label: "OpenAI Responses", hint: "支持 Responses 接口的服务" },
  { id: "anthropic-messages", label: "Anthropic 兼容", hint: "Messages 接口" },
];

export function protocolLabel(protocol: CustomProviderProtocol): string {
  return CUSTOM_PROTOCOLS.find((item) => item.id === protocol)?.label ?? protocol;
}

/** Built-in providers with a working credential first, then the rest; custom endpoints keep their own group. */
export function groupProviders(providers: readonly RuntimeProvider[]) {
  const builtin = providers.filter((provider) => provider.kind === "builtin");
  return {
    connected: builtin.filter((provider) => provider.credential.configured),
    // A built-in without a fixed endpoint cannot be connected by a key alone; custom endpoints cover that case.
    available: builtin.filter((provider) => !provider.credential.configured && provider.endpoint),
    custom: providers.filter((provider) => provider.kind === "custom"),
  };
}

export type CredentialView =
  | { kind: "oauth"; label: string }
  | { kind: "environment"; label: string }
  | { kind: "key"; label: string }
  | { kind: "missing"; label: string };

export function credentialView(provider: RuntimeProvider): CredentialView {
  const { credential } = provider;
  if (provider.auth === "oauth") {
    return credential.configured ? { kind: "oauth", label: "已登录" } : { kind: "missing", label: "未登录" };
  }
  if (!credential.configured) return { kind: "missing", label: "未配置密钥" };
  if (credential.source === "environment") return { kind: "environment", label: "来自环境变量" };
  return { kind: "key", label: credential.hint ? `密钥 ••••${credential.hint}` : "已保存密钥" };
}

/** Only stored API keys can be replaced or removed here; OAuth logins and environment keys stay untouched. */
export function canEditCredential(provider: RuntimeProvider): boolean {
  return provider.auth === "api-key" && provider.credential.source !== "environment";
}

export function canRemoveCredential(provider: RuntimeProvider): boolean {
  return canEditCredential(provider) && provider.credential.source === "auth-file";
}

export function endpointLabel(endpoint: string | null): string | undefined {
  if (!endpoint) return undefined;
  try {
    const url = new URL(endpoint);
    const path = url.pathname.replace(/\/+$/u, "");
    return url.host + (path && path !== "/" ? path : "");
  } catch {
    return endpoint;
  }
}

export function modelCountLabel(provider: RuntimeProvider): string {
  if (!provider.modelCount) return "暂无模型";
  return `${provider.modelCount} 个模型`;
}

export interface CustomProviderDraft {
  displayName: string;
  id: string;
  protocol: CustomProviderProtocol;
  baseUrl: string;
  apiKey: string;
  models: string[];
}

export function emptyCustomProviderDraft(): CustomProviderDraft {
  return { displayName: "", id: "", protocol: "openai-chat-completions", baseUrl: "", apiKey: "", models: [] };
}

export function draftFromProvider(provider: Extract<RuntimeProvider, { kind: "custom" }>): CustomProviderDraft {
  return { displayName: provider.displayName, id: provider.id, protocol: provider.protocol, baseUrl: provider.endpoint ?? "",
    apiKey: "", models: provider.models.map((model) => model.id) };
}

/** A lowercase slug for the provider id; names without Latin letters fall back to "custom". */
export function providerIdFromName(name: string, taken: ReadonlySet<string>): string {
  const base = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48) || "custom";
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Model ids typed or pasted as one per line, or separated by commas and spaces. */
export function splitModelIds(text: string): string[] {
  return text.split(/[\s,，]+/u).map((value) => value.trim()).filter(Boolean);
}

export function addModelIds(current: readonly string[], ids: readonly string[]): string[] {
  const next = [...current];
  for (const id of ids) if (!next.includes(id)) next.push(id);
  return next;
}

export type CustomProviderErrors = Partial<Record<"displayName" | "id" | "baseUrl" | "models", string>>;

export function validateCustomProviderDraft(draft: CustomProviderDraft, taken: ReadonlySet<string>, creating: boolean): CustomProviderErrors {
  const errors: CustomProviderErrors = {};
  if (!draft.displayName.trim()) errors.displayName = "请填写名称。";
  if (creating) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(draft.id)) errors.id = "只能使用小写字母、数字和连字符。";
    else if (taken.has(draft.id)) errors.id = "这个标识已被使用。";
  }
  const url = URL.canParse(draft.baseUrl.trim()) ? new URL(draft.baseUrl.trim()) : undefined;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) errors.baseUrl = "请填写以 https:// 或 http:// 开头的地址。";
  else if (url.username || url.password || url.hash) errors.baseUrl = "地址中不要包含账号或 # 片段，密钥请填在下方。";
  if (!draft.models.length) errors.models = "至少添加一个模型。";
  return errors;
}

/** Keep the capabilities of models that were already configured; new ids start as text models. */
export function providerFromDraft(draft: CustomProviderDraft, previous: readonly CustomProviderModel[] = []): CreateProviderRequest {
  const models = draft.models.map((id) => previous.find((model) => model.id === id) ?? { id });
  const key = draft.apiKey.trim();
  return { id: draft.id, displayName: draft.displayName.trim(), protocol: draft.protocol, baseUrl: draft.baseUrl.trim(), models,
    ...(key ? { apiKey: key } : {}) };
}

export function providerInitial(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? "?";
}

const FRIENDLY_ERRORS: readonly [RegExp, string][] = [
  [/cannot modify a stored OAuth credential|uses OAuth login/u, "这个服务商使用账号登录，不能用密钥覆盖或移除。"],
  [/Provider already exists/u, "这个标识已被使用。"],
  [/Unknown provider/u, "找不到这个服务商，可能已被删除。"],
  [/Invalid custom provider definitions/u, "providers.json 格式有误，请先修正文件。"],
  [/Model discovery timed out/u, "接口响应超时，请检查地址是否可以访问。"],
  [/invalid or unsuccessful model listing/u, "接口没有返回有效的模型列表，请检查地址、协议和密钥。"],
  [/built-in provider or alias/u, "这个标识与内置服务商重名，请换一个。"],
];

/** Strip Electron's IPC prefix and explain the provider errors people can act on. */
export function friendlyProviderError(message: string): string {
  const plain = message.replace(/^Error invoking remote method '[^']+':\s*/u, "").replace(/^(?:Type)?Error:\s*/u, "");
  return FRIENDLY_ERRORS.find(([pattern]) => pattern.test(plain))?.[1] ?? plain;
}
