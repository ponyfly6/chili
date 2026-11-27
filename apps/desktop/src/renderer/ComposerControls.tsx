import { useEffect, useId, useRef, useState } from "react";
import type { ModelSelection, ReasoningLevel, RuntimeModelDescriptor, RuntimePermissionProfileDescriptor, RuntimePermissionProfileId, ServiceTier } from "@chili/protocol";
import { ModelPicker } from "./ModelPicker.js";
import {
  connectionLabel, modelChipLabel, modelConnectionChoices, permissionProfileDescription, permissionProfileLabel, reasoningShortLabel, serviceTierLabel,
} from "./composer-controls-model.js";
import { modelKey as keyOf } from "./task-console-model.js";
import { isCompositionKey, isMenuNavigationKey, menuNavigationTarget } from "./keyboard-navigation.js";
import "./composer-controls.css";

export function ComposerModelChip({ models, modelKey, reasoning, reasoningLevels, serviceTier, serviceTiers, fallback, disabled,
  onModel, onReasoning, onServiceTier }: {
  models: readonly RuntimeModelDescriptor[];
  modelKey: string;
  reasoning: ReasoningLevel | "";
  reasoningLevels: readonly ReasoningLevel[];
  serviceTier: ServiceTier | "";
  serviceTiers: readonly ServiceTier[];
  fallback?: ModelSelection | undefined;
  disabled: boolean;
  onModel: (key: string) => void;
  onReasoning: (level: ReasoningLevel) => void;
  onServiceTier: (tier: ServiceTier) => void;
}) {
  const connections = modelConnectionChoices(models, modelKey, fallback);
  return <ModelPicker label="Composer model" variant="chip" models={models} value={modelKey} disabled={disabled}
    fallback={fallback} placeholder="默认模型" triggerText={modelChipLabel(models, modelKey, reasoning, undefined, serviceTier)} onChange={onModel}>
    {reasoningLevels.length ? <div className="reasoning-segments">
      <span id="composer-reasoning-label">思考深度</span>
      <div role="radiogroup" aria-labelledby="composer-reasoning-label">
        {reasoningLevels.map((level) => <button key={level} type="button" role="radio" aria-checked={level === reasoning}
          onMouseDown={(event) => event.preventDefault()} onClick={() => onReasoning(level)}>{reasoningShortLabel(level)}</button>)}
      </div>
    </div> : null}
    {connections.length > 1 ? <div className="reasoning-segments">
      <span id="composer-connection-label">连接</span>
      <div role="radiogroup" aria-labelledby="composer-connection-label">
        {connections.map((route) => {
          const key = keyOf(route);
          return <button key={key} type="button" role="radio" aria-checked={key === modelKey} disabled={"available" in route && route.available === false}
            onMouseDown={(event) => event.preventDefault()} onClick={() => { if (key !== modelKey) onModel(key); }}>{connectionLabel(route)}</button>;
        })}
      </div>
    </div> : null}
    {serviceTiers.length > 1 ? <div className="reasoning-segments">
      <span id="composer-speed-label">速度</span>
      <div role="radiogroup" aria-labelledby="composer-speed-label">
        {serviceTiers.map((tier) => <button key={tier} type="button" role="radio" aria-checked={tier === (serviceTier || "standard")}
          onMouseDown={(event) => event.preventDefault()} onClick={() => onServiceTier(tier)}>{serviceTierLabel(tier)}</button>)}
      </div>
    </div> : null}
  </ModelPicker>;
}

export function ComposerAddMenu({ disabled, onChooseImage, onOpenTools }: {
  disabled: boolean;
  onChooseImage: () => void;
  onOpenTools: () => void;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (disabled) panel.current?.hidePopover(); }, [disabled]);
  function choose(action: () => void) {
    panel.current?.hidePopover();
    action();
  }
  return <>
    <button ref={trigger} type="button" className="composer-add" aria-label="添加" title="添加"
      aria-haspopup="menu" popoverTarget={id} disabled={disabled}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
    </button>
    <div ref={panel} id={id} popover="auto" role="menu" aria-label="添加" className="composer-add-menu"
      onToggle={(event) => { if (event.newState === "open") panel.current?.querySelector("button")?.focus(); }}
      onKeyDown={(event) => {
        if (isCompositionKey(event.nativeEvent)) return;
        if (event.key === "Escape") {
          event.preventDefault(); event.stopPropagation(); panel.current?.hidePopover(); trigger.current?.focus();
        } else if (isMenuNavigationKey(event.key)) {
          const items = Array.from(event.currentTarget.querySelectorAll("button"));
          const next = menuNavigationTarget(event.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);
          if (next !== undefined) { event.preventDefault(); items[next]?.focus(); }
        }
      }}>
      <div className="composer-add-title">添加</div>
      <button type="button" role="menuitem" onClick={() => choose(onChooseImage)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 13V7a4 4 0 0 1 8 0v9a6 6 0 0 1-12 0V8m8-1v9a2 2 0 1 1-4 0v-3" /></svg>选择图片…
      </button>
      <button type="button" role="menuitem" onClick={() => choose(onOpenTools)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 5 6 6-6 6m8 0h6" /></svg>工具与技能
      </button>
    </div>
  </>;
}

export function ComposerPermissionChip({ profiles, value, disabled, onChange, loopback, onToggleLoopback }: {
  profiles: readonly RuntimePermissionProfileDescriptor[];
  value: RuntimePermissionProfileId;
  disabled: boolean;
  onChange: (profile: RuntimePermissionProfileId) => void;
  loopback?: { on: boolean; label: string; title: string } | undefined;
  onToggleLoopback?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const expanded = open && !disabled;
  useEffect(() => {
    if (!expanded) return;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    (items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0])?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [expanded]);
  const close = () => { setOpen(false); triggerRef.current?.focus({ preventScroll: true }); };
  return <div className="composer-menu-root" ref={rootRef}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={(event) => {
      if (!expanded || isCompositionKey(event.nativeEvent)) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (!isMenuNavigationKey(event.key)) return;
      const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
      const next = menuNavigationTarget(event.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);
      if (next === undefined) return;
      event.preventDefault();
      items[next]?.focus();
    }}>
    <button ref={triggerRef} type="button" className={`composer-chip${loopback?.on ? " is-loopback-on" : ""}`} aria-label="Permission mode" aria-haspopup="menu" aria-expanded={expanded}
      title={`${permissionProfileLabel(value)}${loopback?.on ? " · 会话回环已开启" : ""} · 仅适用于当前会话`} disabled={disabled} onClick={() => setOpen(!expanded)}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 5 6.2v5.4c0 4.3 2.9 7.7 7 8.9 4.1-1.2 7-4.6 7-8.9V6.2l-7-2.7Z" /></svg>
      <span>{permissionProfileLabel(value)}{loopback?.on ? " · 回环" : ""}</span>
      <svg className="composer-chip-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
    </button>
    {expanded ? <div ref={menuRef} className="composer-chip-menu" role="menu" aria-label="权限模式">
      {profiles.map((profile) => <button key={profile.id} type="button" role="menuitemradio" aria-checked={profile.id === value}
        disabled={Boolean(profile.disabledReason)} title={profile.disabledReason}
        onClick={() => { if (profile.id !== value) onChange(profile.id); close(); }}>
        <span><strong>{permissionProfileLabel(profile.id)}</strong><small>{permissionProfileDescription(profile.id)}</small></span>
        {profile.id === value ? <span className="composer-chip-check" aria-hidden="true">✓</span> : null}
      </button>)}
      {loopback && onToggleLoopback ? <>
        <div className="composer-chip-menu-divider" role="separator" />
        <button type="button" role="menuitemcheckbox" aria-checked={loopback.on} title={loopback.title}
          onClick={() => { close(); onToggleLoopback(); }}>
          <span><strong>会话回环</strong><small>{loopback.on ? "已开启 · 允许命令连接本机服务" : "允许命令连接本机回环服务"}</small></span>
          {loopback.on ? <span className="composer-chip-check" aria-hidden="true">✓</span> : null}
        </button>
      </> : null}
      <p>仅适用于当前会话</p>
    </div> : null}
  </div>;
}

export function ComposerSubmitButton({ mode, disabled, onSend, onStop }: {
  mode: "send" | "stop";
  disabled: boolean;
  onSend: () => void;
  onStop: () => void;
}) {
  return mode === "stop"
    ? <button type="button" className="send-button is-stop" aria-label="Stop current turn" title="停止（Esc）" disabled={disabled} onClick={onStop}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" /></svg>
    </button>
    : <button type="button" className="send-button" aria-label="Send message" title="发送（Enter）" disabled={disabled} onClick={onSend}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m0 0-6 6m6-6 6 6" /></svg>
    </button>;
}
