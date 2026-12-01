import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isResultPreviewUrl, type DesktopResultRead } from "../shared/result-preview.js";
import type { DesktopResult } from "./result-model.js";
import type { ControlTransport } from "./transport.js";
import "./results-panel.css";

export interface ResultsPanelProps {
  transport: ControlTransport;
  sessionId: string;
  workspace: string | undefined;
  results: readonly DesktopResult[];
  selectedPath?: string;
  onSelect?: (path: string) => void;
  renderMarkdown?: (text: string) => ReactNode;
  onContinue?: (path: string) => void;
  /** A file a reply referenced; it gets a temporary tab when it is not a delivery. */
  referencedPath?: string;
  /** A line to reveal in the selected file (from a file reference in a reply). */
  selectedLine?: number;
  /** Installed editors the selected file can be opened in. */
  editors?: readonly ("vscode" | "cursor")[];
  onOpenInEditor?: (path: string, line: number | undefined, app: "vscode" | "cursor") => Promise<unknown>;
}

const EDITOR_LABELS = { vscode: "VS Code", cursor: "Cursor" } as const;

/** A file a reply referenced that is not a delivery still gets a temporary tab. */
function withReference(results: readonly DesktopResult[], path: string | undefined): readonly DesktopResult[] {
  if (!path || results.some((result) => result.path === path)) return results;
  return [...results, { id: `reference:${path}`, path, label: path.split("/").at(-1) || path, description: "回复中引用的文件", source: "assistant", messageId: "", updatedAt: 0 }];
}

/** Key the panel by project/session so a change of owner releases its read. */
export function ResultsPanel(props: ResultsPanelProps) {
  return <ResultsPanelContent key={`${props.workspace ?? ""}:${props.sessionId}`} {...props} />;
}

function ResultsPanelContent({ transport, results: deliveries, selectedPath, referencedPath, selectedLine, onSelect, renderMarkdown, onContinue, editors = [], onOpenInEditor }: ResultsPanelProps) {
  const [localPath, setLocalPath] = useState<string>();
  const results = useMemo(() => withReference(deliveries, referencedPath), [deliveries, referencedPath]);
  const selected = results.find((result) => result.path === (localPath ?? selectedPath)) ?? results.find((result) => result.path === selectedPath) ?? results[0];
  const line = selected?.path === selectedPath ? selectedLine : undefined;
  const [editorError, setEditorError] = useState<string>();
  const [read, setRead] = useState<{ path: string; revision: string; result: DesktopResultRead }>();
  const [error, setError] = useState<string>();
  const [source, setSource] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const path = selected?.path;
  const revision = `${selected?.messageId ?? ""}:${selected?.updatedAt ?? 0}:${refresh}`;

  useEffect(() => { setSource(Boolean(line)); setEditorError(undefined); }, [path, line]);
  useEffect(() => { setLocalPath(undefined); }, [selectedPath, selectedLine]);

  useEffect(() => {
    let active = true;
    setRead(undefined);
    setError(undefined);
    if (!path) return;
    if (!transport.readResult) { setError("当前连接不支持本地文件预览。"); return; }
    void transport.readResult(path).then((result) => {
      if (active) setRead({ path, revision, result });
    }).catch(() => {
      if (active) setError("暂时无法读取这个文件，请刷新后重试。");
    });
    return () => { active = false; };
  }, [transport, path, revision]);
  const result = read && read.path === path && read.revision === revision ? read.result : undefined;
  const ready = result?.status === "ready" ? result : undefined;
  const loading = Boolean(path && !result && !error);
  const canPreview = ready && ["markdown", "html"].includes(ready.kind);

  return <section className="results-panel" aria-label="交付文件" aria-busy={loading}>
    <header className="results-panel-header">
      <div><h2>{selected ? selected.label : "还没有交付文件"}</h2>{selected?.description ? <p className="results-description">{selected.description}</p> : null}</div>
      {selected ? <button className="results-refresh" type="button" disabled={loading} onClick={() => setRefresh((value) => value + 1)} aria-label="刷新交付文件">↻</button> : null}
    </header>
    {results.length > 1 ? <nav className="results-tabs" aria-label="交付文件列表">{results.map((candidate) =>
      <button key={candidate.id} type="button" aria-pressed={candidate.path === selected?.path} title={candidate.path}
        onClick={() => { setLocalPath(candidate.path); onSelect?.(candidate.path); setSource(false); }}>{candidate.label}</button>)}</nav> : null}
    {selected ? <div className="results-file-toolbar">
      <span className="results-file-path" title={selected.path}>{selected.path}</span>
      {canPreview ? <div className="results-display-modes" role="group" aria-label="文件显示方式">
        <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>预览</button>
        <button type="button" aria-pressed={source} onClick={() => setSource(true)}>源码</button>
      </div> : null}
      {onOpenInEditor && ready ? editors.map((app) => <button key={app} type="button" className="results-open-editor"
        onClick={() => { setEditorError(undefined); onOpenInEditor(selected.path, line, app).catch(() => setEditorError(`无法在 ${EDITOR_LABELS[app]} 中打开`)); }}>
        在 {EDITOR_LABELS[app]} 打开{line ? ` :${line}` : ""}</button>) : null}
    </div> : null}
    {editorError ? <p className="results-status" role="alert">{editorError}</p> : null}
    <div className={`results-preview${ready?.kind === "html" && !source ? " results-preview-html" : ""}`}>
      {!selected ? <div className="results-empty"><span aria-hidden="true">↗</span><h3>交付后，在这里查看</h3><p>Chili 交付的文件会汇集在这里。打开文件后，可以继续提出修改。</p></div> : null}
      {loading ? <p className="results-status" role="status">正在读取文件…</p> : null}
      {error ? <p className="results-status" role="alert">{error}</p> : null}
      {result?.status === "unavailable" ? <p className="results-status" role="status">{unavailableLabel(result.reason)}</p> : null}
      {ready ? <ResultPreviewContent result={ready} label={selected?.label ?? "文件预览"} source={source} {...(line ? { line } : {})} {...(renderMarkdown ? { renderMarkdown } : {})} /> : null}
    </div>
    {selected ? <footer className="results-panel-footer"><span>{ready?.kind === "html" && !source ? "静态预览 · 脚本与外部资源已停用" : ready ? `${formatBytes(ready.bytes)} · 本地文件` : "本地交付文件"}</span>
      {onContinue ? <button type="button" disabled={!ready} onClick={() => { if (ready) onContinue(selected.path); }}>继续修改 <span aria-hidden="true">↗</span></button> : null}
    </footer> : null}
  </section>;
}

export function ResultPreviewContent({ result, label, source = false, line, renderMarkdown }: {
  result: Extract<DesktopResultRead, { status: "ready" }>;
  label: string;
  source?: boolean;
  /** Reveals and marks this 1-based line in the source view. */
  line?: number;
  renderMarkdown?: (text: string) => ReactNode;
}) {
  if (result.kind === "image") return <figure className="results-image"><img alt={label} src={`data:${result.mimeType};base64,${result.content}`} /></figure>;
  if (result.kind === "html" && !source && result.previewUrl && isResultPreviewUrl(result.previewUrl)) {
    return <iframe className="results-html-frame" title={label} src={result.previewUrl} sandbox="" referrerPolicy="no-referrer" />;
  }
  if (result.kind === "markdown" && !source && renderMarkdown) return <article className="results-markdown">{renderMarkdown(result.content)}</article>;
  if (line) return <NumberedSource content={result.content} line={line} />;
  return <pre className="results-source" tabIndex={0} aria-label="交付文件内容"><code>{result.content}</code></pre>;
}

/** Source with line numbers; the referenced line is marked and scrolled into view. */
function NumberedSource({ content, line }: { content: string; line: number }) {
  const target = useRef<HTMLSpanElement>(null);
  const lines = useMemo(() => content.split("\n"), [content]);
  useLayoutEffect(() => { target.current?.scrollIntoView({ block: "center" }); }, [line, content]);
  return <pre className="results-source results-source-numbered" tabIndex={0} aria-label="文件内容"><code>{lines.map((text, index) =>
    <span key={index} ref={index + 1 === line ? target : undefined} className="results-line" data-current={index + 1 === line ? "" : undefined}>
      <span className="results-line-number" aria-hidden="true">{index + 1}</span>{text || " "}{"\n"}</span>)}</code></pre>;
}

export function unavailableLabel(reason: Extract<DesktopResultRead, { status: "unavailable" }>["reason"]): string {
  const labels = {
    outside_workspace: "只能预览当前目录中的文件。",
    missing: "没有找到这个文件，它可能已被移动或删除。",
    unsupported: "暂不支持预览这种文件格式。",
    too_large: "文件较大，暂不支持内嵌预览。文本上限 512 KB，图片上限 4 MB。",
    not_file: "这个引用没有指向普通文件。",
    invalid_text: "这个文件不是可预览的 UTF-8 文本。",
    unavailable: "文件暂时无法读取，或正在被修改。请刷新后重试。",
  };
  return labels[reason];
}

export function formatBytes(bytes: number): string { return bytes < 1_000 ? `${bytes} B` : bytes < 1_000_000 ? `${Math.ceil(bytes / 1_000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`; }
