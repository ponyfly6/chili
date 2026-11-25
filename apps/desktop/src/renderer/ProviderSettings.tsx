import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { RuntimeProvider, RuntimeProviderList } from "@chili/protocol";
import type { DesktopProviderChange } from "../shared/contracts.js";
import type { ControlTransport } from "./transport.js";
import {
  addModelIds, canEditCredential, canRemoveCredential, credentialView, CUSTOM_PROTOCOLS, draftFromProvider, emptyCustomProviderDraft,
  endpointLabel, friendlyProviderError, groupProviders, modelCountLabel, protocolLabel, providerFromDraft, providerIdFromName, providerInitial, splitModelIds,
  validateCustomProviderDraft, type CustomProviderDraft,
} from "./provider-settings-model.js";
import "./provider-settings.css";

type CustomProvider = Extract<RuntimeProvider, { kind: "custom" }>;
type Editor = { kind: "create" } | { kind: "edit"; provider: CustomProvider };

/** 设置 → 模型与账号: provider cards, stored API keys and custom OpenAI/Anthropic-compatible endpoints. */
export function ProviderSettings({ transport, available, onChanged }: {
  transport: ControlTransport; available: boolean; onChanged: () => void;
}) {
  const [list, setList] = useState<RuntimeProviderList>();
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [pending, setPending] = useState<string>();
  const [keyEditor, setKeyEditor] = useState<string>();
  const [editor, setEditor] = useState<Editor>();
  const supported = Boolean(transport.listProviders && transport.changeProvider);

  const load = useCallback(async () => {
    if (!transport.listProviders) return;
    try {
      setList(await transport.listProviders());
      setLoadError(undefined);
    } catch (error) {
      setLoadError(messageOf(error));
    }
  }, [transport]);
  useEffect(() => { if (available) void load(); }, [available, load]);

  const change = async (key: string, value: DesktopProviderChange): Promise<boolean> => {
    if (!transport.changeProvider) return false;
    setPending(key);
    setActionError(undefined);
    try {
      setList(await transport.changeProvider(value));
      onChanged();
      return true;
    } catch (error) {
      setActionError(messageOf(error));
      return false;
    } finally {
      setPending(undefined);
    }
  };
  const openConfig = async () => {
    setActionError(undefined);
    try { await transport.openProviderConfig?.(); } catch (error) { setActionError(messageOf(error)); }
  };

  if (!supported || !available) {
    return <div className="settings-empty"><p>{supported ? "打开一个目录并等待 Chili 就绪后，就可以管理模型与账号。" : "当前连接不支持管理模型与账号。"}</p></div>;
  }
  if (editor) {
    return <CustomProviderForm editor={editor} transport={transport} taken={new Set(list?.providers.map((provider) => provider.id) ?? [])}
      busy={pending !== undefined} error={actionError}
      onCancel={() => { setEditor(undefined); setActionError(undefined); }}
      onSubmit={async (value, apiKey) => {
        const saved = editor.kind === "create"
          ? await change("custom", { action: "create", provider: value })
          : await change("custom", { action: "update", provider: withoutKey(value) })
            && (!apiKey || await change("custom", { action: "credential.set", id: value.id, apiKey }));
        if (saved) setEditor(undefined);
      }} />;
  }
  if (!list) {
    return <div className="settings-empty"><p>{loadError ? `暂时无法读取模型账号：${loadError}` : "正在读取模型账号…"}</p>
      {loadError ? <button className="secondary" onClick={() => void load()}>重试</button> : null}</div>;
  }

  const groups = groupProviders(list.providers);
  const card = (provider: RuntimeProvider) => <ProviderCard key={provider.id} provider={provider} pending={pending}
    editingKey={keyEditor === provider.id} onEditKey={(open) => { setKeyEditor(open ? provider.id : undefined); setActionError(undefined); }}
    onSaveKey={async (apiKey) => { if (await change(provider.id, { action: "credential.set", id: provider.id, apiKey })) setKeyEditor(undefined); }}
    onRemoveKey={() => void change(provider.id, { action: "credential.delete", id: provider.id })}
    onEdit={provider.kind === "custom" ? () => { setEditor({ kind: "edit", provider }); setActionError(undefined); } : undefined}
    onDelete={provider.kind === "custom" ? () => void change(provider.id, { action: "delete", id: provider.id }) : undefined} />;

  return <div className="provider-settings">
    <div className="provider-toolbar">
      <p>账号与密钥保存在这台电脑上，所有目录共用。密钥只显示末 4 位。</p>
      <button type="button" className="secondary" onClick={() => void openConfig()}>打开配置文件</button>
    </div>
    {list.configError ? <p className="provider-banner" role="alert">providers.json 无法读取，自定义端点暂不可用。修正文件后重新打开此页。</p> : null}
    {actionError ? <p className="provider-banner" role="alert">{actionError}</p> : null}
    <ProviderGroup title="已连接" scope={groups.connected.length ? `${groups.connected.length} 个服务商` : "尚未连接服务商"}>
      {groups.connected.length ? <div className="provider-grid">{groups.connected.map(card)}</div>
        : <p className="settings-note">为下方任一服务商填写 API Key，或添加自定义端点。</p>}
    </ProviderGroup>
    <ProviderGroup title="自定义端点" scope="OpenAI 或 Anthropic 兼容接口">
      <div className="provider-grid">
        {groups.custom.map(card)}
        <button type="button" className="provider-add" disabled={Boolean(list.configError)} onClick={() => { setEditor({ kind: "create" }); setActionError(undefined); }}>
          <span aria-hidden="true">＋</span>添加端点<small>填写地址、密钥与模型</small>
        </button>
      </div>
    </ProviderGroup>
    {groups.available.length ? <ProviderGroup title="更多服务商" scope="填写 API Key 后即可使用">
      <div className="provider-grid">{groups.available.map(card)}</div>
    </ProviderGroup> : null}
    <p className="settings-note">当前会话的模型、思考深度和速度，在输入框下方的模型按钮中切换。</p>
  </div>;
}

function ProviderGroup({ title, scope, children }: { title: string; scope: string; children: ReactNode }) {
  return <section className="settings-section provider-group"><header><h4>{title}</h4><span>{scope}</span></header>{children}</section>;
}

function ProviderCard({ provider, pending, editingKey, onEditKey, onSaveKey, onRemoveKey, onEdit, onDelete }: {
  provider: RuntimeProvider; pending: string | undefined; editingKey: boolean;
  onEditKey: (open: boolean) => void; onSaveKey: (apiKey: string) => Promise<void>; onRemoveKey: () => void;
  onEdit: (() => void) | undefined; onDelete: (() => void) | undefined;
}) {
  const view = credentialView(provider);
  const busy = pending !== undefined;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const endpoint = endpointLabel(provider.endpoint);
  const detail = provider.kind === "custom" ? protocolLabel(provider.protocol) : endpoint;
  return <article className={`provider-card${provider.credential.configured ? " is-connected" : ""}`} aria-label={provider.displayName}>
    <header className="provider-card-head">
      <span className="provider-mark" aria-hidden="true">{providerInitial(provider.displayName)}</span>
      <span className="provider-name"><strong>{provider.displayName}</strong>{detail ? <small title={provider.endpoint ?? undefined}>{detail}</small> : null}</span>
      <span className={`provider-status is-${view.kind}`}>{view.kind === "missing" ? "未连接" : "已连接"}</span>
    </header>
    {provider.kind === "custom" ? <p className="provider-models" title={provider.models.map((model) => model.id).join("\n")}>
      {provider.models.slice(0, 3).map((model) => <code key={model.id}>{model.displayName ?? model.id}</code>)}
      {provider.models.length > 3 ? <span>+{provider.models.length - 3}</span> : null}
    </p> : null}
    {editingKey ? <KeyForm provider={provider} busy={busy} onCancel={() => onEditKey(false)} onSave={onSaveKey} />
      : confirmDelete ? <div className="provider-card-foot provider-confirm">
        <span>删除端点和它保存的密钥？</span>
        <span className="provider-actions">
          <button type="button" className="text-button" disabled={busy} onClick={() => setConfirmDelete(false)}>取消</button>
          <button type="button" className="text-button is-danger" disabled={busy} onClick={onDelete}>删除</button>
        </span>
      </div>
      : <div className="provider-card-foot">
        <span className="provider-credential">{provider.auth === "oauth" ? `ChatGPT 账号 · ${view.label}` : view.label}
          {provider.kind === "builtin" ? <> · {modelCountLabel(provider)}</> : null}</span>
        <span className="provider-actions">
          {canEditCredential(provider) ? <button type="button" className="text-button" disabled={busy} onClick={() => onEditKey(true)}>
            {provider.credential.configured ? "更换密钥" : "填写密钥"}</button> : null}
          {canRemoveCredential(provider) && provider.kind === "builtin" ? <button type="button" className="text-button" disabled={busy}
            aria-label={`移除 ${provider.displayName} 的密钥`} onClick={onRemoveKey}>移除</button> : null}
          {onEdit ? <button type="button" className="text-button" disabled={busy} onClick={onEdit}>编辑</button> : null}
          {onDelete ? <button type="button" className="text-button" disabled={busy} aria-label={`删除 ${provider.displayName}`}
            onClick={() => setConfirmDelete(true)}>删除</button> : null}
        </span>
      </div>}
    {provider.auth === "oauth" && !provider.credential.configured ? <p className="provider-hint">在终端运行 chili，输入 /auth login 登录 ChatGPT。</p> : null}
    {view.kind === "environment" ? <p className="provider-hint">环境变量中的密钥优先生效，需在启动 Chili 的环境中修改。</p> : null}
  </article>;
}

function KeyForm({ provider, busy, onCancel, onSave }: {
  provider: RuntimeProvider; busy: boolean; onCancel: () => void; onSave: (apiKey: string) => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const submit = (event: FormEvent) => { event.preventDefault(); if (value.trim() && !busy) void onSave(value.trim()); };
  return <form className="provider-key-form" onSubmit={submit}>
    <input ref={input} type="password" autoComplete="off" spellCheck={false} value={value} placeholder="粘贴 API Key"
      aria-label={`${provider.displayName} API Key`} onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }} />
    <button type="button" className="text-button" disabled={busy} onClick={onCancel}>取消</button>
    <button type="submit" className="primary" disabled={busy || !value.trim()}>{busy ? "保存中…" : "保存"}</button>
  </form>;
}

function CustomProviderForm({ editor, transport, taken, busy, error, onCancel, onSubmit }: {
  editor: Editor; transport: ControlTransport; taken: ReadonlySet<string>; busy: boolean; error: string | undefined;
  onCancel: () => void; onSubmit: (value: ReturnType<typeof providerFromDraft>, apiKey: string | undefined) => Promise<void>;
}) {
  const creating = editor.kind === "create";
  const previous = editor.kind === "edit" ? editor.provider.models : [];
  const [draft, setDraft] = useState<CustomProviderDraft>(() => editor.kind === "edit" ? draftFromProvider(editor.provider) : emptyCustomProviderDraft());
  const [idEdited, setIdEdited] = useState(!creating);
  const [modelInput, setModelInput] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [discovery, setDiscovery] = useState<{ state: "idle" | "loading" } | { state: "done"; models: string[] } | { state: "failed"; message: string }>({ state: "idle" });
  const ids = useId();
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { form.current?.scrollIntoView({ block: "start" }); }, []);
  const errors = validateCustomProviderDraft(draft, taken, creating);
  const shown = attempted ? errors : {};
  const update = (patch: Partial<CustomProviderDraft>) => setDraft((current) => {
    const next = { ...current, ...patch };
    if (creating && !idEdited && patch.displayName !== undefined) next.id = providerIdFromName(patch.displayName, taken);
    return next;
  });
  const addModels = (text: string) => {
    const added = splitModelIds(text);
    if (added.length) update({ models: addModelIds(draft.models, added) });
    setModelInput("");
  };
  const discover = async () => {
    if (!transport.discoverProviderModels || errors.baseUrl) { setAttempted(true); return; }
    setDiscovery({ state: "loading" });
    try {
      const key = draft.apiKey.trim();
      const result = await transport.discoverProviderModels({ protocol: draft.protocol, baseUrl: draft.baseUrl.trim(),
        ...(key ? { apiKey: key } : creating ? {} : { providerId: draft.id }) });
      setDiscovery({ state: "done", models: result.models });
    } catch (cause) {
      setDiscovery({ state: "failed", message: messageOf(cause) });
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setAttempted(true);
    if (busy || Object.keys(errors).length) return;
    const value = providerFromDraft(draft, previous);
    void onSubmit(value, creating ? undefined : draft.apiKey.trim() || undefined);
  };

  return <form ref={form} className="provider-form" onSubmit={submit} noValidate>
    <header className="provider-form-head">
      <button type="button" className="text-button" onClick={onCancel}>‹ 模型与账号</button>
      <h4>{creating ? "添加自定义端点" : `编辑 ${editor.provider.displayName}`}</h4>
    </header>
    {error ? <p className="provider-banner" role="alert">{error}</p> : null}
    <div className="provider-form-grid">
      <label className="provider-field"><span>名称</span>
        <input aria-label="名称" value={draft.displayName} placeholder="例如 公司网关" maxLength={80} aria-invalid={Boolean(shown.displayName)}
          onChange={(event) => update({ displayName: event.target.value })} />
        {shown.displayName ? <small className="field-error">{shown.displayName}</small> : null}
      </label>
      <label className="provider-field"><span>标识</span>
        <input aria-label="标识" value={draft.id} disabled={!creating} spellCheck={false} maxLength={64} aria-invalid={Boolean(shown.id)}
          onChange={(event) => { setIdEdited(true); update({ id: event.target.value.toLowerCase() }); }} />
        <small>{creating ? `模型将显示为 ${draft.id || "标识"}/模型名` : "创建后不能修改"}</small>
        {shown.id ? <small className="field-error">{shown.id}</small> : null}
      </label>
    </div>
    <fieldset className="provider-field provider-protocols"><legend>接口协议</legend>
      <div role="radiogroup" aria-label="接口协议">
        {CUSTOM_PROTOCOLS.map((protocol) => <button key={protocol.id} type="button" role="radio" aria-checked={draft.protocol === protocol.id}
          onClick={() => update({ protocol: protocol.id })}><strong>{protocol.label}</strong><small>{protocol.hint}</small></button>)}
      </div>
    </fieldset>
    <label className="provider-field"><span>接口地址</span>
      <input aria-label="接口地址" value={draft.baseUrl} type="url" spellCheck={false} placeholder={draft.protocol === "anthropic-messages" ? "https://api.example.com" : "https://api.example.com/v1"}
        aria-invalid={Boolean(shown.baseUrl)} onChange={(event) => update({ baseUrl: event.target.value })} />
      {shown.baseUrl ? <small className="field-error">{shown.baseUrl}</small> : null}
    </label>
    <label className="provider-field"><span>API Key</span>
      <input aria-label="API Key" value={draft.apiKey} type="password" autoComplete="off" spellCheck={false}
        placeholder={creating ? "可选，本地服务通常不需要" : editor.provider.credential.configured ? `留空保持当前密钥（••••${editor.provider.credential.hint ?? ""}）` : "可选"}
        onChange={(event) => update({ apiKey: event.target.value })} />
    </label>
    <div className="provider-field"><span id={`${ids}-models`}>模型</span>
      <div className="provider-model-list" aria-labelledby={`${ids}-models`}>
        {draft.models.map((model) => <span className="provider-model-chip" key={model}><code>{model}</code>
          <button type="button" aria-label={`移除模型 ${model}`} onClick={() => update({ models: draft.models.filter((item) => item !== model) })}>×</button></span>)}
        <input value={modelInput} spellCheck={false} placeholder={draft.models.length ? "继续添加" : "输入模型 ID，回车添加"} aria-label="添加模型 ID"
          onChange={(event) => setModelInput(event.target.value)}
          onBlur={() => addModels(modelInput)}
          onPaste={(event) => { const text = event.clipboardData.getData("text"); if (/[\s,，]/u.test(text.trim())) { event.preventDefault(); addModels(text); } }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === ",") { event.preventDefault(); addModels(modelInput); }
            else if (event.key === "Backspace" && !modelInput && draft.models.length) update({ models: draft.models.slice(0, -1) });
          }} />
      </div>
      {shown.models ? <small className="field-error">{shown.models}</small> : null}
      <div className="provider-discovery">
        <button type="button" className="secondary" disabled={discovery.state === "loading" || !transport.discoverProviderModels} onClick={() => void discover()}>
          {discovery.state === "loading" ? "正在获取…" : "从接口获取模型"}</button>
        {discovery.state === "failed" ? <small className="field-error">获取失败：{discovery.message}</small> : null}
        {discovery.state === "done" && !discovery.models.length ? <small>接口没有返回模型，可以手动添加。</small> : null}
      </div>
      {discovery.state === "done" && discovery.models.length ? <div className="provider-discovered" aria-label="可添加的模型">
        <div className="provider-discovered-head"><span>接口返回 {discovery.models.length} 个模型</span>
          <button type="button" className="text-button" onClick={() => update({ models: addModelIds(draft.models, discovery.models) })}>全部添加</button></div>
        <div className="provider-discovered-list">{discovery.models.map((model) => {
          const added = draft.models.includes(model);
          return <button type="button" key={model} aria-pressed={added}
            onClick={() => update({ models: added ? draft.models.filter((item) => item !== model) : addModelIds(draft.models, [model]) })}>
            <span aria-hidden="true">{added ? "✓" : "＋"}</span><code>{model}</code></button>;
        })}</div>
      </div> : null}
    </div>
    <div className="provider-form-actions">
      <button type="button" className="secondary" disabled={busy} onClick={onCancel}>取消</button>
      <button type="submit" className="primary" disabled={busy}>{busy ? "保存中…" : creating ? "添加端点" : "保存修改"}</button>
    </div>
  </form>;
}

function withoutKey(value: ReturnType<typeof providerFromDraft>) {
  const { apiKey: _apiKey, ...definition } = value;
  return definition;
}

function messageOf(error: unknown): string {
  return friendlyProviderError(error instanceof Error ? error.message : String(error));
}
