import { DEFAULT_CLASSIFIER_SETTINGS, isRetiredModel } from "@chili/protocol";
import { useState, type ReactNode } from "react";
import type { DelegationPolicy, ModelSelection, RuntimeModelDescriptor, RuntimePermissionConfig, RuntimeClassifierSettings, RuntimePermissionProfileId } from "@chili/protocol";
import type { DesktopSessionConfig } from "../shared/contracts.js";
import type { DesktopAppearance } from "./theme.js";
import { AppearanceControls } from "./AppearanceControls.js";
import { RemoteControlPanel } from "./RemoteControlPanel.js";
import { McpConnectionList } from "./McpConnectionList.js";
import { ModelPicker } from "./ModelPicker.js";
import { ProviderSettings } from "./ProviderSettings.js";
import type { ControlTransport } from "./transport.js";
import { connectionLabel, FULL_ACCESS_WARNING, modelConnectionChoices, needsFullAccessConfirmation, permissionProfileLabel } from "./composer-controls-model.js";
import { settingsPages, type ReadingPreferences, type SettingsPage } from "./conversation-design.js";
import {
  CLASSIFIER_ENABLED_HINT, CLASSIFIER_FAST_PATH_HINT, CLASSIFIER_REPORT_HINT, CLASSIFIER_THRESHOLD_HINT,
  classifierReportCommand, formatClassifierThreshold,
} from "./classifier-settings-model.js";
import { modelKey } from "./task-console-model.js";

export interface SessionSettingsValues {
  permissionProfile: RuntimePermissionProfileId;
  reviewInstructions: string;
  reviewerModelKey: string;
  classifier: RuntimeClassifierSettings;
  delegationPolicy?: DelegationPolicy;
}

export function DesktopSettings({ page, onPage, project, defaults, config, models, disabled, delegationReadOnly, busy, sessionBusy,
  appearance, onAppearance, themeSaveFailed, themeSaving, preferences, onPreferences, preferenceSaveFailed,
  transport, providersAvailable, onProvidersChanged, onSave, onReloadMcp, onMcpConnection, onPrompt, onClose,
}: {
  page: SettingsPage; onPage: (page: SettingsPage) => void; project: string; defaults: RuntimePermissionConfig | undefined;
  config: DesktopSessionConfig | undefined; models: readonly RuntimeModelDescriptor[]; disabled: boolean;
  busy: boolean; sessionBusy: boolean; delegationReadOnly: boolean;
  appearance: DesktopAppearance; onAppearance: (patch: Partial<DesktopAppearance>) => void; themeSaveFailed: boolean; themeSaving: boolean;
  preferences: ReadingPreferences; onPreferences: (value: ReadingPreferences) => void; preferenceSaveFailed: boolean;
  transport: ControlTransport; providersAvailable: boolean; onProvidersChanged: () => void;
  onSave: (values: SessionSettingsValues) => void; onReloadMcp: () => void;
  onMcpConnection?: (server: string, connect: boolean) => void;
  onPrompt: (text: string) => void; onClose: () => void;
}) {
  const selected = settingsPages.find((item) => item.id === page)!;
  return <>
    <nav className="settings-nav" aria-label="设置分类">
      <h2 id="desktop-settings-title">设置</h2>
      {settingsPages.map((item, index) => <button key={item.id} type="button" aria-pressed={page === item.id}
        disabled={busy} onClick={() => onPage(item.id)}><span aria-hidden="true">{["◐", "✳", "◇", "⊞", "☷", "▯"][index]}</span>{item.label}</button>)}
      <p className="settings-directory">当前目录<span title={project}>{project}</span></p>
    </nav>
    <div className="settings-main">
      <header className="settings-heading"><div><h3>{selected.label}</h3><p>{selected.description}</p></div>
        <button className="icon-button" aria-label="关闭设置" disabled={busy || themeSaving} onClick={onClose}>×</button></header>
      <div className="settings-content">
        {page === "general" ? <>
          <SettingsSection title="外观" scope="整个客户端">
            <AppearanceControls value={appearance} onChange={onAppearance} />
            {themeSaveFailed ? <p role="alert" className="field-error">外观已应用，但保存失败。<button className="text-button" onClick={() => onAppearance(appearance)}>重试保存</button></p> : null}
          </SettingsSection>
          <SettingsSection title="阅读" scope="整个客户端">
            <label className="settings-row"><span>默认展开工作过程（调试）<small>默认收起成一行「已工作 X 分 X 秒」，点开即可查看。调试时打开，让每个任务的过程默认展开。</small></span><input type="checkbox" checked={preferences.expandWork} onChange={(event) => onPreferences({ ...preferences, expandWork: event.target.checked })} /></label>
            {preferenceSaveFailed ? <p role="alert" className="field-error">此次偏好未能保存，重启后将恢复上次保存的设置。</p> : null}
          </SettingsSection>
          <p className="settings-note">Chili 需要保持打开才能继续处理。重新打开后，可以接着已有会话。</p>
          <p className="settings-saved" role="status">{themeSaving ? "正在保存…" : "偏好自动保存在这台电脑上"}</p>
        </> : null}
        {page === "models" ? <ProviderSettings transport={transport} available={providersAvailable} onChanged={onProvidersChanged} /> : null}
        {page === "permissions" ? defaults ? <SessionPreferencesForm key={`${config?.model.sessionId ?? ""}:${defaults.revision}`} permission={defaults} config={config} delegationReadOnly={delegationReadOnly} models={models} disabled={disabled} onSave={onSave} project={project} />
          : <p>正在读取个人默认设置…</p> : null}
        {page === "tools" ? <>
          <SettingsSection title="工具连接 · MCP" scope="当前目录与会话">
            <div className="settings-row"><span>连接状态<small>{config ? `${config.mcp.summary.running} / ${config.mcp.summary.total} 个连接正在运行` : "选择会话后查看连接状态"}</small></span><button className="secondary" disabled={disabled || sessionBusy || !config} onClick={onReloadMcp}>重新读取配置</button></div>
            {sessionBusy && config ? <p className="settings-note">当前会话正在运行，结束后即可更改工具连接。</p> : null}
            {config ? <McpConnectionList servers={config.mcp.servers} disabled={disabled || sessionBusy} {...(onMcpConnection ? { onConnection: onMcpConnection } : {})} /> : null}
            {config?.mcp.servers.length === 0 ? <p className="settings-note">当前没有配置工具连接。</p> : null}
            <p className="settings-note">连接来自已有的个人和目录配置，供此目录内的会话使用。重新读取配置会断开已有连接，随后可逐个连接需要的工具。</p>
          </SettingsSection>
          <SettingsSection title="技能" scope="个人与当前目录">
            <p className="settings-note">Chili 会按当前目录发现可用技能。可以在会话中查看技能，并说明你希望使用的方法。</p>
            <button className="secondary" disabled={disabled} onClick={() => onPrompt("列出当前目录中可用的技能，简要说明各自能帮我做什么。")}>在会话中查看技能</button>
          </SettingsSection>
        </> : null}
        {page === "memory" ? <>
          <SettingsSection title="目录说明" scope={project}>
            <div className="settings-row"><span>AGENTS.md<small>这个目录的说明与工作约定，供会话沿用。</small></span><button className="secondary" disabled={disabled} onClick={() => onPrompt("读取当前目录适用的 AGENTS.md，向我说明已有的工作约定。先不要修改。")}>查看说明</button></div>
            <p className="settings-note">可以让 Chili 把你的偏好整理到目录说明中。每次修改仍会遵循当前权限。</p>
            <button className="secondary" disabled={disabled} onClick={() => onPrompt("请帮我更新这个目录的 AGENTS.md，记住以下工作偏好：\n")}>添加目录偏好</button>
          </SettingsSection>
          <SettingsSection title="个人记忆" scope="所有目录">
            <p className="settings-note">Chili 可以保存个人与目录记忆。当前可在会话中查看和管理，桌面列表仍在完善。</p>
            <button className="secondary" disabled={disabled} onClick={() => onPrompt("从当前会话提供的记忆目录中读取相关 Markdown 文件，查看个人与当前项目的记忆，简要说明内容和适用范围。先不要修改。")}>在会话中查看记忆</button>
          </SettingsSection>
        </> : null}
        {page === "phone" ? <RemoteControlPanel embedded /> : null}
      </div>
    </div>
  </>;
}

function SettingsSection({ title, scope, children }: { title: string; scope: string; children: ReactNode }) {
  return <section className="settings-section"><header><h4>{title}</h4><span>{scope}</span></header>{children}</section>;
}

function ModelConnectionSelect({ catalog, value, fallback, disabled, label, onChange }: {
  catalog: readonly RuntimeModelDescriptor[]; value: string; fallback?: ModelSelection | undefined;
  disabled: boolean; label: string; onChange: (key: string) => void;
}) {
  const choices = modelConnectionChoices(catalog, value, fallback);
  if (choices.length < 2) return null;
  return <label className="settings-row"><span>{label}</span><select value={value} disabled={disabled}
    onChange={(event) => onChange(event.target.value)}>
    {choices.map((route) => <option key={route.provider} value={modelKey(route)} disabled={"available" in route && route.available === false}>
      {connectionLabel(route)}
    </option>)}
  </select></label>;
}

function SessionPreferencesForm({ permission, config, models, disabled, delegationReadOnly, onSave, project }: {
  permission: RuntimePermissionConfig; config: DesktopSessionConfig | undefined; models: readonly RuntimeModelDescriptor[];
  disabled: boolean; delegationReadOnly: boolean; onSave: (values: SessionSettingsValues) => void; project: string;
}) {
  const catalog = models.length ? models : config?.model.models ?? [];
  const [values, setValues] = useState<SessionSettingsValues>(() => ({
    permissionProfile: permission.profile,
    reviewInstructions: permission.reviewInstructions,
    reviewerModelKey: permission.reviewerModel ? modelKey(permission.reviewerModel) : "",
    classifier: permission.classifier ?? { ...DEFAULT_CLASSIFIER_SETTINGS },
    ...(config ? { delegationPolicy: config.delegation.policy } : {}),
  }));
  const [fullAccessAcknowledged, setFullAccessAcknowledged] = useState(false);
  const confirmFullAccess = needsFullAccessConfirmation(permission.profile, values.permissionProfile);
  const reviewerModel = permission.reviewerModel;
  const missingReviewerModel = reviewerModel && !catalog.some((model) => modelKey(model) === modelKey(reviewerModel));
  const setReviewer = (key: string) => setValues((current) => ({ ...current, reviewerModelKey: key }));
  const reviewerFallback = missingReviewerModel && !isRetiredModel(reviewerModel.provider, reviewerModel.model) ? reviewerModel : undefined;
  const valid = values.permissionProfile === "full-access" ? !confirmFullAccess || fullAccessAcknowledged : values.reviewInstructions.trim().length > 0;
  return <form onSubmit={(event) => { event.preventDefault(); if (valid && !disabled) onSave(values); }}>
    <SettingsSection title="工作权限" scope="个人默认设置">
      <label className="settings-row"><span>权限方式</span><select aria-label="Task permission profile" value={values.permissionProfile} disabled={disabled} onChange={(event) => setValues({ ...values, permissionProfile: event.target.value as RuntimePermissionProfileId })}>
        {permission.profiles.map((profile) => <option key={profile.id} value={profile.id} disabled={Boolean(profile.disabledReason)}>{permissionProfileLabel(profile.id)}</option>)}
      </select></label>
      <p className="settings-note">{permission.profiles.find((item) => item.id === values.permissionProfile)?.description}</p>
      {confirmFullAccess ? <label className="settings-row settings-risk-acknowledgement"><span>我了解风险<small>{FULL_ACCESS_WARNING}</small></span>
        <input type="checkbox" aria-label="确认开启完全访问" checked={fullAccessAcknowledged} disabled={disabled} onChange={(event) => setFullAccessAcknowledged(event.target.checked)} /></label> : null}
      <p className="settings-note">新建会话时使用这些默认设置。</p>
      {values.permissionProfile === "auto-review" ? <>
        <div className="settings-row"><span>审查模型<small>独立判断即将执行的操作。</small></span><ModelPicker label="审查模型" models={catalog}
          value={values.reviewerModelKey} disabled={disabled} defaultLabel="使用默认模型"
          fallback={reviewerFallback} onChange={setReviewer} /></div>
        <ModelConnectionSelect catalog={catalog} value={values.reviewerModelKey} fallback={reviewerFallback} disabled={disabled} label="审查模型连接" onChange={setReviewer} />
        <label className="settings-review-instructions"><span>审查说明</span><textarea aria-label="审查说明" value={values.reviewInstructions} maxLength={32_000} rows={10} disabled={disabled} onChange={(event) => setValues({ ...values, reviewInstructions: event.target.value })} /></label>
        <div className="settings-row"><p className="settings-note">描述你希望放行或阻止的操作。每次审查都会参考这份说明。</p><button type="button" className="secondary" disabled={disabled} onClick={() => setValues({ ...values, reviewInstructions: permission.defaultReviewInstructions })}>恢复默认说明</button></div>
        {!values.reviewInstructions.trim() ? <p className="field-error">请填写审查说明，或恢复默认说明。</p> : null}
      </> : null}
    </SettingsSection>
    <ClassifierSettings value={values.classifier} disabled={disabled} project={project}
      onChange={(classifier) => setValues((current) => ({ ...current, classifier }))} />
    {config ? <SettingsSection title="分工协作" scope="当前会话">
      <label className="settings-row"><span>允许其他助手参与<small>复杂需求可以由多个助手分工处理。</small></span><select aria-label="Task delegation" value={values.delegationPolicy} disabled={disabled || delegationReadOnly} onChange={(event) => setValues({ ...values, delegationPolicy: event.target.value as DelegationPolicy })}>
        <option value="explicit">仅当我要求</option><option value="proactive">按需分工</option><option value="off">关闭</option>
      </select></label>
    </SettingsSection> : null}
    <div className="settings-save"><button className="primary" type="submit" disabled={disabled || !valid}>{disabled ? "暂不可修改" : "保存设置"}</button></div>
  </form>;
}

/** Design §9.4: shadow mode by default, fast path off until the shadow report says otherwise. */
export function ClassifierSettings({ value, disabled, project, onChange }: {
  value: RuntimeClassifierSettings; disabled: boolean; project: string;
  onChange: (value: RuntimeClassifierSettings) => void;
}) {
  const [reportOpen, setReportOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const command = classifierReportCommand(project);
  return <SettingsSection title="风险分类器" scope="个人默认设置 · 帮我批准">
    <label className="settings-row"><span>启用风险分类器<small>{CLASSIFIER_ENABLED_HINT}</small></span>
      <input type="checkbox" aria-label="启用风险分类器" checked={value.enabled} disabled={disabled}
        onChange={(event) => onChange({ ...value, enabled: event.target.checked, ...(event.target.checked ? {} : { fastPath: false }) })} /></label>
    <label className="settings-row"><span>低风险快速通道<small>{CLASSIFIER_FAST_PATH_HINT}</small></span>
      <input type="checkbox" aria-label="低风险快速通道" checked={value.fastPath} disabled={disabled || !value.enabled}
        onChange={(event) => onChange({ ...value, fastPath: event.target.checked })} /></label>
    <div className="settings-row"><span>低风险阈值<small>{CLASSIFIER_THRESHOLD_HINT}</small></span>
      <output aria-label="低风险阈值">{formatClassifierThreshold(value.threshold)}</output></div>
    <div className="settings-row"><span>影子报告<small>{CLASSIFIER_REPORT_HINT}</small></span>
      <button type="button" className="secondary" aria-expanded={reportOpen} onClick={() => setReportOpen(!reportOpen)}>查看影子报告</button></div>
    {reportOpen ? <div className="settings-classifier-report" role="region" aria-label="影子报告">
      <p className="settings-note">报告读取这个目录的会话记录，在 Chili 源码目录中运行：</p>
      <pre><code>{command}</code></pre>
      <div className="settings-row"><p className="settings-note">输出为 JSON；费用缺少用量数据时记为「未知」。完整审批的拒绝不等于人工确认的结论。</p>
        <button type="button" className="secondary" onClick={() => {
          void navigator.clipboard?.writeText(command).then(() => setCopied(true), () => setCopied(false));
        }}>{copied ? "已复制" : "复制命令"}</button></div>
    </div> : null}
  </SettingsSection>;
}
