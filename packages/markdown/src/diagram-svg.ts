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


const FLOWCHART_HEADER = /^(?:graph|flowchart)\b/i;
/** `id{label}` (a decision) — not `id{{label}}` (a hexagon) or `id@{ … }` (shape metadata). */
const DECISION = /(^|[\s>&|;-])([\p{L}\p{N}_-]+)\{(?!\{)("[^"\n]*"|[^{}"\n]*)\}(?!\})/gu;

/**
 * Decisions drawn as diamonds take as much height as their label is wide, so a two-branch
 * flowchart becomes several times taller than its text. They are laid out as rounded boxes
 * instead and marked so {@link polishSvg} can dash their outline.
 */
export function compactDecisions(source: string): { source: string; decisions: ReadonlySet<string> } {
  const decisions = new Set<string>();
  if (!FLOWCHART_HEADER.test(diagramHeader(source))) return { source, decisions };
  const lines = source.split("\n").map((line) => line.trimStart().startsWith("%%") ? line
    : line.replace(DECISION, (_match, before: string, id: string, label: string) => {
      decisions.add(id);
      const text = label.startsWith('"') ? label : `"${label.trim()}"`;
      return `${before}${id}(${text})`;
    }));
  return decisions.size ? { source: lines.join("\n"), decisions } : { source, decisions };
}

const NUMBER = String.raw`(-?[\d.]+(?:e-?\d+)?)`;
const LABEL_RECT = new RegExp(String.raw`(<g class="edge-label"[^>]*>\s*<rect) x="${NUMBER}" y="${NUMBER}" width="${NUMBER}" height="${NUMBER}" rx="[^"]*" ry="[^"]*"`, "g");
const LABEL_PILL_HEIGHT = 20;

/**
 * Softens beautiful-mermaid's output toward a document look: rounded boxes, dashed decisions,
 * edge labels in small pills, and groups as a rounded outline with a plain title.
 */
export function polishSvg(svg: string, decisions: ReadonlySet<string> = new Set()): string {
  return svg
    .replace(/(<g class="node" data-id="([^"]*)"[^>]*>\s*<)(rect|polygon)\b([^>]*?)(\s*\/?>)/g, (match, head: string, id: string, tag: string, attributes: string, end: string) => {
      let next = tag === "rect" ? attributes.replace(/\srx="0" ry="0"/, ' rx="8" ry="8"') : attributes;
      if (decisions.has(unescapeXml(id))) {
        next = next.replace(/\srx="[^"]*" ry="[^"]*"/, ' rx="8" ry="8"');
        next += ' stroke-dasharray="4 3"';
      }
      return next === attributes ? match : `${head}${tag}${next}${end}`;
    })
    .replace(LABEL_RECT, (_match, head: string, x: string, y: string, width: string, height: string) => {
      const pill = Math.min(Number(height), LABEL_PILL_HEIGHT);
      const top = Number(y) + (Number(height) - pill) / 2;
      return `${head} x="${x}" y="${round(top)}" width="${width}" height="${pill}" rx="${pill / 2}" ry="${pill / 2}"`;
    })
    .replace(/(<g class="subgraph"[^>]*>\s*<rect\b[^>]*?)\srx="0" ry="0"([^>]*\/>\s*<rect\b[^>]*?)\sfill="[^"]*" stroke="[^"]*"/g,
      '$1 rx="10" ry="10"$2 fill="none" stroke="none"');
}

function round(value: number): string { return String(Math.round(value * 100) / 100); }

function unescapeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|#39);/g, (_match, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[name]!);
}
