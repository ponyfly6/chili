import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { CopyButton } from "./CodeBlock.js";
import { readDiagramTheme, themeKey, useThemeVersion } from "./diagram-theme.js";
import { saveFile, useBlockComplete, useMarkdownHost } from "./host.js";
import { DownloadIcon, ExpandIcon } from "./icons.js";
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

export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function diagramFileName(source: string, extension: string): string {
  let hash = 0;
  for (let index = 0; index < source.length; index += 1) hash = (hash * 31 + source.charCodeAt(index)) >>> 0;
  return `diagram-${hash.toString(36)}.${extension}`;
}

export function MermaidBlock({ source }: { source: string }) {
  const complete = useBlockComplete();
  const host = useMarkdownHost();
  const themeVersion = useThemeVersion();
  const cardRef = useRef<HTMLDivElement>(null);
  const expandRef = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<"diagram" | "source">("diagram");
  const [viewing, setViewing] = useState(false);
  const [state, setState] = useState<DiagramState>();

  useEffect(() => {
    const card = cardRef.current;
    if (!complete || !card) return;
    const theme = readDiagramTheme(card);
    const key = `${themeKey(theme)}\n${source}`;
    const cached = cache.get(key);
    if (cached) {
      setState(cached);
      return;
    }
    let cancelled = false;
    diagramRenderer.load()
      .then((module) => module.renderDiagram(source, theme))
      .then((diagram) => ({ key, diagram }), (error: unknown) => ({ key, error: error instanceof Error ? error.message : String(error) }))
      .then((next) => {
        remember(next);
        if (!cancelled) setState(next);
      });
    return () => { cancelled = true; };
  }, [complete, source, themeVersion]);

  const diagram = state?.diagram;
  const src = useMemo(() => diagram ? svgDataUrl(diagram.svg) : undefined, [diagram]);
  const status = !complete ? "图表生成中…" : state?.error ? undefined : !diagram ? "正在绘制…" : undefined;
  const showSource = view === "source" || !diagram;

  return <div className="md-diagram" ref={cardRef} data-state={state?.error ? "error" : diagram ? "ready" : "pending"}>
    <div className="md-code-bar">
      <span className="md-code-lang">mermaid{status ? <span className="md-diagram-status"> · {status}</span> : null}</span>
      <span className="md-tool-group">
        {diagram ? <span className="md-segmented" role="group" aria-label="显示方式">
          <button type="button" aria-pressed={view === "diagram"} onClick={() => setView("diagram")}>图</button>
          <button type="button" aria-pressed={view === "source"} onClick={() => setView("source")}>源码</button>
        </span> : null}
        <CopyButton text={source} label="复制源码" compact />
        {diagram ? <>
          <button type="button" ref={expandRef} className="md-tool-button" aria-label="放大查看" title="放大查看" onClick={() => setViewing(true)}><ExpandIcon /></button>
          <button type="button" className="md-tool-button" aria-label="下载 SVG" title="下载 SVG"
            onClick={() => { void saveFile(host, diagramFileName(source, "svg"), new Blob([diagram.svg], { type: "image/svg+xml" })); }}><DownloadIcon /></button>
        </> : null}
      </span>
    </div>
    {showSource
      ? <pre className="md-diagram-source"><code>{source}</code></pre>
      : <button type="button" className="md-diagram-figure" onClick={() => setViewing(true)} aria-label="放大查看图表">
        <img src={src} width={diagram.width} height={diagram.height} alt="Mermaid 图表" draggable={false} />
      </button>}
    {state?.error ? <p className="md-diagram-error" role="status">图表无法渲染：{state.error}</p> : null}
    {viewing && diagram ? <Suspense fallback={null}>
      <DiagramViewer diagram={diagram} source={source} onClose={() => { setViewing(false); expandRef.current?.focus(); }} />
    </Suspense> : null}
  </div>;
}
