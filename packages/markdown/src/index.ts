export { Markdown, repairStreamingBlock, type MarkdownProps } from "./Markdown.js";
export { MarkdownHostProvider, useMarkdownHost, type MarkdownHost } from "./host.js";
export { parseFileReference, fileReferenceFromHref, type FileReference } from "./file-refs.js";
export { splitBlocks, codeFenceClosed } from "./blocks.js";
export { normalizeMarkdown } from "./normalize.js";
export { markdownToHast, containsHtml } from "./pipeline.js";
export { safeExternalHref } from "./links.js";
export { markdownPreviewText } from "./preview.js";
export { HighlightedCode } from "./CodeBlock.js";
export { fileBadge } from "./Markdown.js";

import { highlighter } from "./CodeBlock.js";
import { mathRenderer } from "./MathView.js";
import { diagramRenderer } from "./MermaidBlock.js";
import { htmlSupport } from "./pipeline.js";

/**
 * Loads every lazily split feature (HTML, highlighting, math, diagrams); tests use it to render
 * synchronously. Diagrams load only with a DOM: ELK registers itself as a Web Worker on `self`
 * when imported where `document` is missing, which would leak into other code in that process.
 */
export async function preloadMarkdownFeatures(): Promise<void> {
  const diagrams = typeof document !== "undefined" ? [diagramRenderer.load()] : [];
  await Promise.all([htmlSupport.load(), highlighter.load(), mathRenderer.load(), ...diagrams]);
}

/**
 * Warms the parts most replies need (HTML tags, code highlighting) when the app is idle.
 * `diagrams` also warms Mermaid (a large chunk; worthwhile where it loads from disk), so
 * conversations opened later draw their diagrams in the first frame.
 */
export function preloadMarkdownCore(options: { diagrams?: boolean } = {}): void {
  const idle = (run: () => void, timeout: number) => typeof requestIdleCallback === "function"
    ? requestIdleCallback(run, { timeout }) : setTimeout(run, 500);
  idle(() => {
    void htmlSupport.load().catch(() => undefined);
    void highlighter.load().catch(() => undefined);
    if (options.diagrams && typeof document !== "undefined") idle(() => { void diagramRenderer.load().catch(() => undefined); }, 8_000);
  }, 3_000);
}
