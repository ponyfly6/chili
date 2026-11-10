import type { DesktopAppearance, DesktopFont, DesktopPalette, DesktopTheme } from "../shared/appearance.js";
export { parseDesktopTheme, type DesktopTheme } from "../shared/appearance.js";
export { parseDesktopAppearance, type DesktopAppearance } from "../shared/appearance.js";

export const desktopPaletteOptions: readonly { id: DesktopPalette; label: string; description: string }[] = [
  { id: "mist", label: "雾白", description: "干净、轻盈" },
  { id: "paper", label: "暖纸", description: "奶油色与陶土" },
  { id: "sage", label: "鼠尾草", description: "安静的自然绿" },
  { id: "sea", label: "浅海", description: "柔和的雾蓝" },
];

export const desktopFontOptions: readonly { id: DesktopFont; label: string; description: string }[] = [
  { id: "system", label: "系统", description: "清晰、熟悉" },
  { id: "rounded", label: "圆润", description: "柔和、轻松" },
  { id: "humanist", label: "人文", description: "衬线正文，适合长文" },
];

export const desktopThemeOptions: readonly { id: DesktopTheme; label: string; description: string }[] = [
  { id: "system", label: "System", description: "Match your Mac" },
  { id: "dark", label: "Dark", description: "Warm charcoal" },
  { id: "light", label: "Light", description: "Soft ivory" },
];

export function applyDesktopTheme(theme: DesktopTheme, root: Pick<HTMLElement, "setAttribute"> = document.documentElement): void {
  // CSS color-scheme follows OS changes automatically when the preference is system.
  root.setAttribute("data-theme", theme);
}

export function applyDesktopAppearance(appearance: DesktopAppearance, root: Pick<HTMLElement, "setAttribute"> = document.documentElement): void {
  applyDesktopTheme(appearance.theme, root);
  root.setAttribute("data-palette", appearance.palette);
  root.setAttribute("data-font", appearance.font);
  root.setAttribute("data-text-size", appearance.textSize);
}
