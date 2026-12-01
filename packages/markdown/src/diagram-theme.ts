import { useEffect, useState } from "react";

export interface DiagramTheme {
  background: string;
  foreground: string;
  line: string;
  accent: string;
  muted: string;
  surface: string;
  border: string;
  font: string;
  dark: boolean;
}

/** Each colour falls back from a markdown-specific token to the app's own token. */
const TOKENS: Record<Exclude<keyof DiagramTheme, "font" | "dark">, string> = {
  background: "var(--md-diagram-bg, var(--canvas, var(--panel-raised, #fffdf9)))",
  foreground: "var(--md-diagram-fg, var(--text, #29251f))",
  line: "var(--md-diagram-line, var(--text-secondary, #625b51))",
  accent: "var(--md-diagram-accent, var(--accent, #c73920))",
  muted: "var(--md-diagram-muted, var(--muted, #756d62))",
  surface: "var(--md-diagram-surface, var(--panel, #f8f6f1))",
  border: "var(--md-diagram-border, var(--line-strong, #d9d2c7))",
};

type Rgba = [number, number, number, number];

function rgba(color: string): Rgba | undefined {
  const match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?/i.exec(color);
  if (!match) return undefined;
  const alpha = match[4] === undefined ? 1 : match[4].endsWith("%") ? Number.parseFloat(match[4]) / 100 : Number(match[4]);
  return [Number(match[1]), Number(match[2]), Number(match[3]), alpha];
}

/** Translucent tokens (e.g. hairline borders) are flattened onto the diagram background. */
export function flattenColor(color: string, background: string): string {
  const top = rgba(color);
  if (!top) return color;
  const base = rgba(background) ?? [255, 255, 255, 1];
  const [r, g, b] = [0, 1, 2].map((channel) => Math.round(top[channel]! * top[3] + base[channel]! * (1 - top[3])));
  return `#${[r, g, b].map((part) => part!.toString(16).padStart(2, "0")).join("")}`;
}

function luminance(color: string): number {
  const value = /^#([0-9a-f]{6})$/i.exec(color)?.[1];
  if (!value) return 1;
  const [r, g, b] = [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** App tokens may use light-dark(); a probe element resolves them to concrete colours. */
export function readDiagramTheme(element: HTMLElement): DiagramTheme {
  const probe = document.createElement("span");
  probe.hidden = true;
  element.append(probe);
  try {
    const computed = Object.fromEntries(Object.entries(TOKENS).map(([key, expression]) => {
      probe.style.color = expression;
      return [key, getComputedStyle(probe).color];
    })) as Record<keyof typeof TOKENS, string>;
    const background = flattenColor(computed.background, "rgb(255, 255, 255)");
    const resolved = Object.fromEntries(Object.entries(computed).map(([key, color]) => [key, flattenColor(color, background)])) as Record<keyof typeof TOKENS, string>;
    const font = getComputedStyle(element).fontFamily || "system-ui, sans-serif";
    return { ...resolved, font, dark: luminance(resolved.background) < 0.4 };
  } finally {
    probe.remove();
  }
}

export function themeKey(theme: DiagramTheme): string {
  return [theme.background, theme.foreground, theme.line, theme.accent, theme.muted, theme.surface, theme.border, theme.font].join("|");
}

let version = 0;
const listeners = new Set<() => void>();
let watching = false;

function watchTheme(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  const bump = () => { version += 1; for (const listener of listeners) listener(); };
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", bump);
  new MutationObserver(bump).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style", "data-palette"] });
}

/** Changes whenever the app theme may have changed, so diagrams re-render in the new colours. */
export function useThemeVersion(): number {
  const [current, setCurrent] = useState(version);
  useEffect(() => {
    watchTheme();
    const listener = () => setCurrent(version);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  return current;
}
