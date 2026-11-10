export type DesktopTheme = "system" | "dark" | "light";
export const DESKTOP_PALETTES = ["mist", "paper", "sage", "sea"] as const;
export const DESKTOP_FONTS = ["system", "rounded", "humanist"] as const;
export const DESKTOP_TEXT_SIZES = ["small", "default", "large"] as const;
export type DesktopPalette = typeof DESKTOP_PALETTES[number];
export type DesktopFont = typeof DESKTOP_FONTS[number];
export type DesktopTextSize = typeof DESKTOP_TEXT_SIZES[number];

export interface DesktopAppearance {
  theme: DesktopTheme;
  palette: DesktopPalette;
  font: DesktopFont;
  textSize: DesktopTextSize;
}

export const DEFAULT_DESKTOP_APPEARANCE: Readonly<DesktopAppearance> = {
  theme: "system", palette: "mist", font: "system", textSize: "default",
};

export function parseDesktopTheme(value: unknown): DesktopTheme {
  return value === "dark" || value === "light" ? value : "system";
}

/** Old theme-only files and individually invalid fields retain usable defaults. */
export function parseDesktopAppearance(value: unknown): DesktopAppearance {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    theme: parseDesktopTheme(record.theme),
    palette: DESKTOP_PALETTES.includes(record.palette as DesktopPalette) ? record.palette as DesktopPalette : "mist",
    font: DESKTOP_FONTS.includes(record.font as DesktopFont) ? record.font as DesktopFont : "system",
    textSize: DESKTOP_TEXT_SIZES.includes(record.textSize as DesktopTextSize) ? record.textSize as DesktopTextSize : "default",
  };
}
