import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { CopyButton } from "./CodeBlock.js";
import { readDiagramTheme, themeKey, useThemeVersion } from "./diagram-theme.js";
import { copyText, saveFile, useBlockComplete, useMarkdownHost } from "./host.js";
import { CheckIcon, ExpandIcon, MoreIcon } from "./icons.js";
import { lazyModule } from "./lazy.js";
import type { RenderedDiagram } from "./mermaid-render.js";

export const diagramRenderer = lazyModule(() => import("./mermaid-render.js"));
const DiagramViewer = lazy(() => import("./DiagramViewer.js"));

type DiagramState = { key: string; diagram?: RenderedDiagram; error?: string };

/** Rendered diagrams survive remounts (history refreshes, list re-keys). */
const cache = new Map<string, DiagramState>();
const CACHE_LIMIT = 64;
function remember(state: DiagramState): void {
  cache.delete(state.key);
  cache.set(state.key, state);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

/** The theme last read from the page, so a remount can find its cached diagram before layout. */
let lastThemeKey: string | undefined;

/**
 * Diagram sizes persist across reloads, so a diagram that still has to render (the official
 * renderer is asynchronous) reserves its final box instead of resizing the conversation.
 */
const SIZE_STORE = "chili.markdown.diagram-sizes.v1";
const SIZE_LIMIT = 300;
let sizes: Map<string, readonly [number, number]> | undefined;
function knownSizes(): Map<string, readonly [number, number]> {
  if (sizes) return sizes;
  sizes = new Map();
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(SIZE_STORE) ?? "[]");
    if (Array.isArray(stored)) for (const entry of stored) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1])
        && entry[1].length === 2 && entry[1].every((value: unknown) => typeof value === "number" && value > 0 && value < 100_000)) {
        sizes.set(entry[0], [entry[1][0], entry[1][1]]);
      }
    }
  } catch {
    // Storage may be unavailable or corrupt; sizes are only a layout hint.
  }
  return sizes;
}
function rememberSize(source: string, diagram: RenderedDiagram): void {
  const known = knownSizes();
  const key = sourceHash(source);
  const previous = known.get(key);
  if (previous?.[0] === diagram.width && previous[1] === diagram.height) return;
  known.delete(key);
  known.set(key, [diagram.width, diagram.height]);
  while (known.size > SIZE_LIMIT) known.delete(known.keys().next().value!);
  try {
    globalThis.localStorage?.setItem(SIZE_STORE, JSON.stringify([...known]));
  } catch {
    // Best effort.
  }
}

function sourceHash(source: string): string {
  let hash = 0;
  for (let index = 0; index < source.length; index += 1) hash = (hash * 31 + source.charCodeAt(index)) >>> 0;
  return `${hash.toString(36)}-${source.length.toString(36)}`;
}

export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function diagramFileName(source: string, extension: string): string {
  let hash = 0;
  for (let index = 0; index < source.length; index += 1) hash = (hash * 31 + source.charCodeAt(index)) >>> 0;
  return `diagram-${hash.toString(36)}.${extension}`;
}

function settle(next: DiagramState, source: string): DiagramState {
  remember(next);
  if (next.diagram) rememberSize(source, next.diagram);
  return next;
}

export function MermaidBlock({ source }: { source: string }) {
  const complete = useBlockComplete();
  const host = useMarkdownHost();
  const themeVersion = useThemeVersion();
  const cardRef = useRef<HTMLDivElement>(null);
  const expandRef = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<"diagram" | "source">("diagram");
  const [viewing, setViewing] = useState(false);
  const [state, setState] = useState<DiagramState | undefined>(() => lastThemeKey !== undefined ? cache.get(`${lastThemeKey}\n${source}`) : undefined);

  // Layout effect: a cached diagram, or one the native renderer draws synchronously, is in
  // place before the first paint, so opening a conversation never shows a placeholder that
  // then changes height.
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!complete || !card) return;
    const theme = readDiagramTheme(card);
    lastThemeKey = themeKey(theme);
    const key = `${lastThemeKey}\n${source}`;
    const cached = cache.get(key);
    if (cached) {
      setState(cached);
      return;
    }
    const immediate = diagramRenderer.get()?.renderDiagramNow(source, theme);
    if (immediate) {
      setState(settle({ key, diagram: immediate }, source));
      return;
    }
    let cancelled = false;
    diagramRenderer.load()
      .then((module) => module.renderDiagram(source, theme))
      .then((diagram) => ({ key, diagram }), (error: unknown) => ({ key, error: error instanceof Error ? error.message : String(error) }))
      .then((next) => {
        settle(next, source);
        if (!cancelled) setState(next);
      });
    return () => { cancelled = true; };
  }, [complete, source, themeVersion]);

  const diagram = state?.diagram;
  const src = useMemo(() => diagram ? svgDataUrl(diagram.svg) : undefined, [diagram]);
  const status = !complete ? "图表生成中…" : undefined;
  // While streaming the source is the progress; once complete, a pending diagram holds its box.
  const pending = complete && !diagram && !state?.error;
  const showSource = !pending && (view === "source" || !diagram);
  const size = pending ? knownSizes().get(sourceHash(source)) : undefined;
  const downloadSvg = () => { if (diagram) void saveFile(host, diagramFileName(source, "svg"), new Blob([diagram.svg], { type: "image/svg+xml" })); };

  // No card: the diagram sits in the reply like a figure; its tools appear on hover or focus.
  return <div className="md-diagram" ref={cardRef} data-state={state?.error ? "error" : diagram ? "ready" : "pending"} data-view={showSource ? "source" : "diagram"}>
    <div className="md-diagram-tools">
      {status ? <span className="md-diagram-status" role="status">{status}</span> : null}
      {diagram ? <>
        <DiagramMenu source={source} view={view} onView={setView} onDownload={downloadSvg} />
        <button type="button" ref={expandRef} className="md-tool-button" aria-label="放大查看" title="放大查看" onClick={() => setViewing(true)}><ExpandIcon /></button>
      </> : complete ? <CopyButton text={source} label="复制源码" compact /> : null}
    </div>
    {pending
      ? <div className="md-diagram-figure md-diagram-placeholder" aria-hidden="true">
        <span className="md-diagram-slot" style={size ? diagramWidth(size[0], size[1], { aspectRatio: `${size[0]} / ${size[1]}` }) : undefined} />
      </div>
      : showSource
      ? <pre className="md-diagram-source"><code>{source}</code></pre>
      : <div className="md-diagram-figure" onClick={() => setViewing(true)}>
        <img src={src} width={diagram!.width} height={diagram!.height} style={diagramWidth(diagram!.width, diagram!.height)} alt="Mermaid 图表" draggable={false} />
      </div>}
    {state?.error ? <p className="md-diagram-error" role="status">图表无法渲染：{state.error}</p> : null}
    {viewing && diagram ? <Suspense fallback={null}>
      <DiagramViewer diagram={diagram} source={source} onClose={() => { setViewing(false); expandRef.current?.focus(); }} />
    </Suspense> : null}
  </div>;
}

/**
 * A diagram shrinks to fit the column, and a tall one toward {@link TALL_DIAGRAM_HEIGHT}, but
 * only down to a readable size (node labels near 10px); past that it scrolls sideways or is
 * simply tall. Pure CSS, so the box is final before the first paint.
 */
export const MIN_DIAGRAM_SCALE = 0.75;
export const TALL_DIAGRAM_HEIGHT = 640;
export function diagramWidth(width: number, height: number, extra: CSSProperties = {}): CSSProperties {
  const readable = Math.round(width * MIN_DIAGRAM_SCALE);
  const preferred = height > TALL_DIAGRAM_HEIGHT ? `min(100%, ${Math.round(width * TALL_DIAGRAM_HEIGHT / height)}px)` : "100%";
  return { ...extra, width: `clamp(${readable}px, ${preferred}, ${width}px)` };
}

function DiagramMenu({ source, view, onView, onDownload }: { source: string; view: "diagram" | "source"; onView: (view: "diagram" | "source") => void; onDownload: () => void }) {
  const host = useMarkdownHost();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<"done" | "failed">();
  const rootRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (!rootRef.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onPointer, true); document.removeEventListener("keydown", onKey, true); };
  }, [open]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const run = (action: () => void) => () => { setOpen(false); action(); };
  return <span className="md-diagram-menu" ref={rootRef} data-open={open ? "" : undefined}>
    <button type="button" ref={buttonRef} className="md-tool-button" aria-label="更多图表操作" title={copied === "done" ? "已复制" : copied === "failed" ? "复制失败" : "更多"}
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{copied === "done" ? <CheckIcon /> : <MoreIcon />}</button>
    {open ? <span className="md-menu" role="menu">
      <button type="button" role="menuitem" onClick={run(() => onView(view === "source" ? "diagram" : "source"))}>{view === "source" ? "查看图表" : "查看源码"}</button>
      <button type="button" role="menuitem" onClick={run(() => { copyText(host, source).then(() => setCopied("done"), () => setCopied("failed")); })}>复制源码</button>
      <button type="button" role="menuitem" onClick={run(onDownload)}>下载 SVG</button>
    </span> : null}
  </span>;
}
