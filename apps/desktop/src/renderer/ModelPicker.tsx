import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { RuntimeModelDescriptor } from "@chili/protocol";
import { modelPickerGroups, modelPickerOptions, type ModelPickerOption } from "./model-picker.js";
import { isCompositionKey, menuNavigationTarget } from "./keyboard-navigation.js";
import "./model-picker.css";

export function ModelPicker({ label, models, value, onChange, disabled = false, fallback, defaultLabel, placeholder = "选择模型", invalid = false,
  variant = "field", triggerText, children }: {
  label: string;
  models: readonly RuntimeModelDescriptor[];
  value: string;
  onChange: (key: string) => void;
  disabled?: boolean;
  fallback?: { key: string; label: string } | undefined;
  defaultLabel?: string | undefined;
  placeholder?: string;
  invalid?: boolean;
  /** A compact composer chip opens upward from its leading edge. */
  variant?: "field" | "chip";
  triggerText?: string | undefined;
  /** Extra controls shown between the list and footer, such as thinking depth. */
  children?: ReactNode;
}) {
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showUnavailable, setShowUnavailable] = useState(false);
  const [activeKey, setActiveKey] = useState<string | undefined>();
  const options = useMemo(() => modelPickerOptions(models, fallback, defaultLabel), [models, fallback, defaultLabel]);
  const groups = modelPickerGroups(options, value, query, showUnavailable);
  const visible = groups.flatMap((group) => group.options);
  const selectable = visible.filter((option) => option.available);
  const active = selectable.find((option) => option.key === activeKey) ?? selectable[0];
  const selected = options.find((option) => option.key === value);
  const unavailableCount = options.filter((option) => !option.available).length;
  const expanded = open && !disabled;
  const optionId = (option: ModelPickerOption) => `${id}-option-${visible.indexOf(option)}`;

  function close(restoreFocus = false): void {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }

  function choose(option: ModelPickerOption): void {
    if (!option.available || disabled) return;
    onChange(option.key);
    close(true);
  }

  function show(): void {
    setQuery("");
    setShowUnavailable(false);
    setActiveKey(value);
    setOpen(true);
  }

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  useLayoutEffect(() => {
    if (!expanded) return;
    const panel = panelRef.current;
    const trigger = triggerRef.current;
    if (!panel || !trigger) return;
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const width = Math.min(380, window.innerWidth - 24);
      const below = window.innerHeight - rect.bottom - 18;
      const above = rect.top - 18;
      const down = below >= Math.min(420, above);
      panel.style.width = `${width}px`;
      panel.style.maxHeight = `${Math.max(0, Math.min(420, down ? below : above))}px`;
      const left = variant === "chip" ? rect.left : rect.right - width;
      panel.style.left = `${Math.max(12, Math.min(left, window.innerWidth - width - 12))}px`;
      panel.style.top = down ? `${rect.bottom + 6}px` : "auto";
      panel.style.bottom = down ? "auto" : `${window.innerHeight - rect.top + 6}px`;
    };
    position();
    // The top layer escapes scrolling settings panels while retaining the dialog's focus scope.
    panel.showPopover();
    searchRef.current?.focus({ preventScroll: true });
    const onScroll = (event: Event) => { if (!(event.target instanceof Node) || !panel.contains(event.target)) position(); };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("resize", position);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      if (panel.matches(":popover-open")) panel.hidePopover();
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [expanded, variant]);

  const activeId = active ? optionId(active) : undefined;
  useEffect(() => {
    if (expanded && activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [expanded, activeId, active?.key]);

  return <div className={`model-picker${variant === "chip" ? " model-picker-chip" : ""}`} ref={rootRef}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}
    onKeyDown={(event) => {
      if (isCompositionKey(event.nativeEvent)) return;
      if (expanded && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
    }}>
    <button ref={triggerRef} type="button" className="model-picker-trigger" aria-label={label}
      aria-haspopup="listbox" aria-describedby={`${id}-value`} aria-expanded={expanded} aria-controls={expanded ? `${id}-list` : undefined}
      aria-invalid={invalid || undefined} disabled={disabled}
      title={selected ? `${selected.label}${selected.detail ? ` · ${selected.detail}` : ""}` : placeholder}
      onClick={() => expanded ? close() : show()}
      onKeyDown={(event) => {
        if (isCompositionKey(event.nativeEvent)) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); show(); }
      }}>
      <span className="model-picker-value" id={`${id}-value`}><span>{triggerText ?? selected?.label ?? placeholder}</span>
        {selected?.detail && !triggerText ? <span className="model-picker-source">{selected.detail}</span> : null}</span>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>
    {expanded ? <div ref={panelRef} popover="manual" className="model-picker-panel">
      <div className="model-picker-search">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.5" /><path d="m13 13 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        <input ref={searchRef} role="combobox" aria-label="搜索模型" aria-expanded="true" aria-autocomplete="list"
          aria-controls={`${id}-list`} aria-activedescendant={activeId} autoComplete="off" spellCheck={false}
          placeholder="搜索模型或来源…" value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveKey(undefined); }}
          onKeyDown={(event) => {
            if (isCompositionKey(event.nativeEvent)) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const index = selectable.findIndex((option) => option.key === active?.key);
              const next = menuNavigationTarget(event.key, index, selectable.length);
              if (next !== undefined) setActiveKey(selectable[next]?.key);
            } else if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (active) choose(active);
            }
          }} />
        <span className="model-picker-shortcut" aria-hidden="true">esc</span>
      </div>
      <div className="model-picker-list" role="listbox" tabIndex={-1} aria-label={label} id={`${id}-list`}>
        {groups.map((group) => <div key={group.key} role="group" aria-label={group.label} className="model-picker-group">
          <div className="model-picker-group-label" aria-hidden="true">{group.label}</div>
          {group.options.map((option) => <div key={option.key} id={optionId(option)} role="option"
            aria-selected={option.key === value} aria-disabled={!option.available || undefined}
            className={`model-picker-option${active?.key === option.key ? " is-active" : ""}`}
            data-model-key={option.key} onPointerMove={() => { if (option.available) setActiveKey(option.key); }}
            onMouseDown={(event) => event.preventDefault()} onClick={() => choose(option)}>
            <span className="model-picker-option-copy"><span>{option.label}</span>
              {group.key === "current" || option.detail !== group.label ? <span className="model-picker-source">{option.detail}</span> : null}</span>
            {!option.available ? <span className="model-picker-unavailable">不可用</span> : null}
            {option.key === value ? <span className="model-picker-check" aria-hidden="true">✓</span> : null}
          </div>)}
        </div>)}
        {!visible.length ? <p className="model-picker-empty" role="status">{query.trim() ? (showUnavailable ? "没有匹配的模型" : "没有匹配的可用模型") : "暂无可用模型"}{unavailableCount && !showUnavailable ? <span>可展开下方不可用模型查看。</span> : null}</p> : null}
      </div>
      {children ? <div className="model-picker-extra">{children}</div> : null}
      <div className="model-picker-footer">
        {unavailableCount ? <button type="button" aria-pressed={showUnavailable} onClick={() => { setShowUnavailable(!showUnavailable); searchRef.current?.focus(); }}>
          {showUnavailable ? "收起" : "显示"}不可用模型 <span>{unavailableCount}</span>
        </button> : <span>{options.length} 个模型</span>}
        <span aria-hidden="true">↑↓ 选择 · ↵ 确认</span>
      </div>
    </div> : null}
  </div>;
}
