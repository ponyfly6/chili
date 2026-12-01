import { renderMermaidSVG } from "beautiful-mermaid";
import type { DiagramTheme } from "./diagram-theme.js";
import { categoricalPalette, compactDecisions, diagramHeader, finalizeSvg, NATIVE_HEADER, polishSvg, type RenderedDiagram } from "./diagram-svg.js";

export { categoricalPalette, diagramHeader, finalizeSvg, type RenderedDiagram } from "./diagram-svg.js";

/**
 * beautiful-mermaid swaps the global `setTimeout` (and may hide `self`) while it first builds
 * its ELK instance, without restoring them if that throws. Restore both regardless, so a
 * failed diagram can never break timers for the rest of the app.
 */
function withGlobalsRestored<T>(run: () => T): T {
  const timer = globalThis.setTimeout;
  const self = Object.getOwnPropertyDescriptor(globalThis, "self");
  try {
    return run();
  } finally {
    if (globalThis.setTimeout !== timer) globalThis.setTimeout = timer;
    if (self && !Object.getOwnPropertyDescriptor(globalThis, "self")) Object.defineProperty(globalThis, "self", self);
  }
}

/**
 * Transparent, so a diagram sits in the reply like the text around it; the viewer and PNG
 * export draw their own background.
 */
export function renderNative(source: string, theme: DiagramTheme): RenderedDiagram {
  const render = (text: string, decisions?: ReadonlySet<string>) => finalizeSvg(polishSvg(withGlobalsRestored(() => renderMermaidSVG(text, {
    bg: theme.background, fg: theme.foreground, line: theme.line, accent: theme.accent, muted: theme.muted,
    surface: theme.surface, border: theme.border, font: theme.font, padding: 16, transparent: true,
  })), decisions), "beautiful");
  const compact = compactDecisions(source);
  if (compact.decisions.size) {
    try {
      return render(compact.source, compact.decisions);
    } catch {
      // The rewrite only changes shapes; if it trips the parser, draw the original.
    }
  }
  return render(source);
}

type MermaidApi = typeof import("mermaid").default;
let mermaidApi: Promise<MermaidApi> | undefined;
let queue: Promise<unknown> = Promise.resolve();
let sequence = 0;

/**
 * Other diagram kinds use the official renderer, serialized because it keeps
 * global state. Under `style-src 'self'` its injected styles are blocked while
 * it measures, so `.md-mermaid-measure` in markdown.css supplies the label font.
 */
async function renderOfficial(source: string, theme: DiagramTheme): Promise<RenderedDiagram> {
  mermaidApi ??= import("mermaid").then((module) => module.default);
  const mermaid = await mermaidApi;
  const run = async (): Promise<RenderedDiagram> => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      darkMode: theme.dark,
      fontFamily: theme.font,
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      themeVariables: {
        darkMode: theme.dark, background: theme.background, fontFamily: theme.font, fontSize: "14px",
        primaryColor: theme.surface, primaryTextColor: theme.foreground, primaryBorderColor: theme.border,
        secondaryColor: theme.surface, tertiaryColor: theme.background, lineColor: theme.line, textColor: theme.foreground,
        mainBkg: theme.surface, nodeBorder: theme.border, clusterBkg: theme.background, titleColor: theme.foreground,
        edgeLabelBackground: theme.background,
        pieStrokeColor: theme.background, pieOuterStrokeColor: theme.border, pieOuterStrokeWidth: "1px",
        pieSectionTextColor: "#ffffff", pieLegendTextColor: theme.foreground, pieTitleTextColor: theme.foreground, pieOpacity: "1",
        ...Object.fromEntries(categoricalPalette(theme).flatMap((color, index) => [[`pie${index + 1}`, color], [`cScale${index}`, color]])),
      },
    } as Parameters<MermaidApi["initialize"]>[0]);
    sequence += 1;
    const id = `chili-mermaid-${sequence}`;
    const holder = document.createElement("div");
    holder.className = "md-mermaid-measure";
    holder.setAttribute("aria-hidden", "true");
    document.body.append(holder);
    try {
      const { svg } = await mermaid.render(id, source, holder);
      return finalizeSvg(svg, "mermaid");
    } finally {
      holder.remove();
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

/** Synchronous, for the diagram kinds the native renderer covers; undefined for the rest. */
export function renderDiagramNow(source: string, theme: DiagramTheme): RenderedDiagram | undefined {
  if (!NATIVE_HEADER.test(diagramHeader(source))) return undefined;
  try {
    return renderNative(source, theme);
  } catch {
    // Valid Mermaid the native renderer does not cover falls through to the official one.
    return undefined;
  }
}

export async function renderDiagram(source: string, theme: DiagramTheme): Promise<RenderedDiagram> {
  const native = renderDiagramNow(source, theme);
  if (native) return native;
  if (typeof document === "undefined" || typeof document.createElement !== "function") throw new Error("此类图表需要在界面中渲染");
  return renderOfficial(source, theme);
}
