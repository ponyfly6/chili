import type { DiagramTheme } from "./diagram-theme.js";

export interface RenderedDiagram { svg: string; width: number; height: number; engine: "beautiful" | "mermaid" }

/** Diagram kinds beautiful-mermaid lays out itself (synchronously, without a DOM). */
export const NATIVE_HEADER = /^(?:(?:graph|flowchart)\s+(?:TB|TD|BT|RL|LR)\b|(?:stateDiagram(?:-v2)?|sequenceDiagram|classDiagram|erDiagram)\s*$|xychart(?:-beta)?\b)/i;

export function diagramHeader(source: string): string {
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("%%")) return trimmed;
  }
  return "";
}

function dimension(value: string | undefined): number | undefined {
  const parsed = value === undefined ? Number.NaN : Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * The SVG is shown through `<img>`: no script runs, page CSP does not block its
 * own styles, and remote resources (e.g. font imports) are never fetched.
 */
export function finalizeSvg(svg: string, engine: RenderedDiagram["engine"]): RenderedDiagram {
  const cleaned = svg.replace(/@import\s+url\([^)]*\)\s*;?/gi, "");
  const open = /<svg\b[^>]*>/i.exec(cleaned);
  if (!open) throw new Error("图表渲染结果无效");
  const tag = open[0];
  const viewBox = /viewBox="\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([\d.e]+)[\s,]+([\d.e]+)\s*"/i.exec(tag);
  const width = dimension(/\swidth="([\d.]+)(?:px)?"/i.exec(tag)?.[1]) ?? dimension(viewBox?.[1]);
  const height = dimension(/\sheight="([\d.]+)(?:px)?"/i.exec(tag)?.[1]) ?? dimension(viewBox?.[2]);
  if (!width || !height) throw new Error("图表尺寸无效");
  let fixed = tag.replace(/\s(?:width|height)="[^"]*"/gi, "").replace(/^<svg\b/i, `<svg width="${width}" height="${height}"`);
  if (!/\sxmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(fixed)) fixed = fixed.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  return { svg: cleaned.replace(tag, fixed), width: Math.ceil(width), height: Math.ceil(height), engine };
}

/** Warm, distinguishable series colours that read on both light and dark backgrounds. */
export function categoricalPalette(theme: DiagramTheme): string[] {
  return theme.dark
    ? ["#e0805a", "#d9b066", "#86b38a", "#7fa3c8", "#b994c9", "#c8b393", "#a78a79", "#73aaa7", "#d98fa0", "#9ea86b", "#8f9bd6", "#c9a27e"]
    : ["#c2643c", "#c9973f", "#5f8f63", "#4f7aa3", "#8d6aa0", "#a89068", "#7d5d4c", "#4d8a87", "#b56b7e", "#7f8a3d", "#6673b8", "#a8794f"];
}

