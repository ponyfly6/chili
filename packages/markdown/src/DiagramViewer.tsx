import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { CopyButton } from "./CodeBlock.js";
import { saveFile, useMarkdownHost } from "./host.js";
import { CloseIcon, DownloadIcon } from "./icons.js";
import type { RenderedDiagram } from "./mermaid-render.js";
import { diagramFileName, svgDataUrl } from "./MermaidBlock.js";

const MIN_SCALE = 0.2;
const MAX_SCALE = 6;
const clamp = (value: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));

async function svgToPng(svg: string, width: number, height: number, background: string): Promise<Blob> {
  const image = new Image();
  image.src = svgDataUrl(svg);
  await image.decode();
  const ratio = Math.min(3, Math.max(2, window.devicePixelRatio || 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * ratio);
  canvas.height = Math.ceil(height * ratio);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建画布");
  context.fillStyle = background;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("导出 PNG 失败")), "image/png"));
}

/** Full-window diagram view: wheel zooms at the cursor, drag pans, Esc closes. */
export default function DiagramViewer({ diagram, source, onClose }: { diagram: RenderedDiagram; source: string; onClose: () => void }) {
  const host = useMarkdownHost();
  const stageRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | undefined>(undefined);
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const [error, setError] = useState<string>();
  const src = useMemo(() => svgDataUrl(diagram.svg), [diagram.svg]);

  const fit = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const scale = clamp(Math.min(2, (stage.clientWidth - 64) / diagram.width, (stage.clientHeight - 64) / diagram.height));
    setView({ scale, x: (stage.clientWidth - diagram.width * scale) / 2, y: (stage.clientHeight - diagram.height * scale) / 2 });
  }, [diagram.width, diagram.height]);

  useLayoutEffect(fit, [fit]);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); onClose(); }
      else if (event.key === "+" || event.key === "=") zoomBy(1.2);
      else if (event.key === "-") zoomBy(1 / 1.2);
      else if (event.key === "0") fit();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  function zoomBy(factor: number, originX?: number, originY?: number) {
    const stage = stageRef.current;
    const ox = originX ?? (stage ? stage.clientWidth / 2 : 0);
    const oy = originY ?? (stage ? stage.clientHeight / 2 : 0);
    setView((current) => {
      const scale = clamp(current.scale * factor);
      const ratio = scale / current.scale;
      return { scale, x: ox - (ox - current.x) * ratio, y: oy - (oy - current.y) * ratio };
    });
  }

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = stage.getBoundingClientRect();
      zoomBy(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)), event.clientX - rect.left, event.clientY - rect.top);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, []);

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, left: view.x, top: view.y };
  }
  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start) return;
    setView((current) => ({ ...current, x: start.left + event.clientX - start.x, y: start.top + event.clientY - start.y }));
  }

  async function downloadPng() {
    setError(undefined);
    try {
      const background = getComputedStyle(stageRef.current!).backgroundColor || "#ffffff";
      await saveFile(host, diagramFileName(source, "png"), await svgToPng(diagram.svg, diagram.width, diagram.height, background));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导出 PNG 失败");
    }
  }

  return createPortal(<div className="md-viewer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="md-viewer" role="dialog" aria-modal="true" aria-label="图表">
      <div className="md-viewer-bar">
        <span className="md-viewer-title">mermaid</span>
        <span className="md-tool-group">
          <span className="md-viewer-zoom" aria-live="polite">{Math.round(view.scale * 100)}%</span>
          <button type="button" className="md-tool-button" aria-label="缩小" onClick={() => zoomBy(1 / 1.2)}>−</button>
          <button type="button" className="md-tool-button" aria-label="放大" onClick={() => zoomBy(1.2)}>＋</button>
          <button type="button" className="md-tool-button" onClick={fit}>适应窗口</button>
          <span className="md-tool-divider" aria-hidden="true" />
          <CopyButton text={source} label="复制源码" />
          <button type="button" className="md-tool-button" onClick={() => { void saveFile(host, diagramFileName(source, "svg"), new Blob([diagram.svg], { type: "image/svg+xml" })); }}><DownloadIcon /><span>下载 SVG</span></button>
          <button type="button" className="md-tool-button" onClick={() => { void downloadPng(); }}><DownloadIcon /><span>下载 PNG</span></button>
          <span className="md-tool-divider" aria-hidden="true" />
          <button type="button" ref={closeRef} className="md-tool-button" aria-label="关闭" onClick={onClose}><CloseIcon /></button>
        </span>
      </div>
      <div ref={stageRef} className="md-viewer-stage" onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={() => { drag.current = undefined; }} onPointerCancel={() => { drag.current = undefined; }} onDoubleClick={fit}>
        <img src={src} width={diagram.width} height={diagram.height} alt="Mermaid 图表" draggable={false}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }} />
      </div>
      <div className="md-viewer-hint">{error ? <span role="alert">{error}</span> : "拖动平移 · 滚轮缩放 · 双击适应 · Esc 关闭"}</div>
    </div>
  </div>, document.body);
}
