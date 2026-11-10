import { desktopFontOptions, desktopPaletteOptions, type DesktopAppearance, type DesktopTheme } from "./theme.js";

export function AppearanceControls({ value, onChange }: {
  value: DesktopAppearance;
  onChange: (patch: Partial<DesktopAppearance>) => void;
}) {
  return <div className="appearance-controls">
    <label className="settings-row"><span>颜色主题</span><select aria-label="颜色主题" value={value.theme} onChange={(event) => onChange({ theme: event.target.value as DesktopTheme })}>
      <option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option>
    </select></label>
    <fieldset className="appearance-choice-group"><legend>主题风格</legend>
      <div className="palette-options">{desktopPaletteOptions.map((option) => <label key={option.id} className="palette-option" data-palette={option.id}>
        <input type="radio" name="desktop-palette" value={option.id} checked={value.palette === option.id} onChange={() => onChange({ palette: option.id })} aria-label={option.label} />
        <span className="palette-preview" aria-hidden="true"><span className="palette-preview-sidebar"><i /><i /><i /></span><span className="palette-preview-chat"><i /><i /><b /></span></span>
        <span className="appearance-choice-label">{option.label}<span className="appearance-choice-check" aria-hidden="true">{value.palette === option.id ? "✓" : ""}</span></span>
        <span className="appearance-choice-note">{option.description}</span>
      </label>)}</div>
    </fieldset>
    <fieldset className="appearance-choice-group"><legend>字体风格</legend>
      <div className="font-options">{desktopFontOptions.map((option) => <label key={option.id} className="font-option" data-font={option.id}>
        <input type="radio" name="desktop-font" value={option.id} checked={value.font === option.id} onChange={() => onChange({ font: option.id })} aria-label={option.label} />
        <span className="font-preview" aria-hidden="true">晴 Aa</span>
        <span className="appearance-choice-label">{option.label}<span className="appearance-choice-check" aria-hidden="true">{value.font === option.id ? "✓" : ""}</span></span>
        <span className="appearance-choice-note">{option.description}</span>
      </label>)}</div>
    </fieldset>
    <label className="settings-row"><span>正文大小<small>用于对话与输入区，代码保持等宽。</small></span><select aria-label="正文大小" value={value.textSize} onChange={(event) => onChange({ textSize: event.target.value as DesktopAppearance["textSize"] })}>
      <option value="small">紧凑 · 13</option><option value="default">标准 · 14</option><option value="large">舒展 · 16</option>
    </select></label>
    <div className="appearance-reading-preview" aria-label="字体预览"><p>把想法慢慢写清楚。</p><span>Chili 帮你整理思路，也留一点呼吸的空间。</span><code>const idea = "Hello, Chili";</code></div>
  </div>;
}
