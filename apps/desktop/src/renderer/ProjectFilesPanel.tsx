import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { fileBadge, HighlightedCode } from "@chili/markdown";
import type { DesktopResultRead } from "../shared/result-preview.js";
import { parseDiff, type DiffFile } from "./diff-model.js";
import { Icon } from "./icons.js";
import {
  ancestorDirectories, changedDirectories, changeMarks, closeTab, fileLanguage, lineCount, openTab, visibleRows,
  type ChangeMark, type DirectoryState,
} from "./project-files-model.js";
import { formatBytes, ResultPreviewContent, unavailableLabel } from "./ResultsPanel.js";
import type { ControlTransport } from "./transport.js";
import "./project-files.css";

export interface FileReveal {
  path: string;
  line?: number;
  /** Changes on every request, so asking for the same file again scrolls to it again. */
  key: number;
}

export interface ProjectFilesPanelProps {
  transport: ControlTransport;
  /** The open task; the workspace diff is read through it. */
  sessionId: string;
  projectName: string;
  /** A file to open and reveal, e.g. from a reference in a reply. */
  reveal?: FileReveal | undefined;
  /** Bumps when the runtime reports file changes, so change marks refresh. */
  revision?: string | number;
  editors?: readonly ("vscode" | "cursor")[];
  onOpenInEditor?: (path: string, line: number | undefined, app: "vscode" | "cursor") => Promise<unknown>;
  renderMarkdown?: (text: string) => ReactNode;
}

const EDITOR_LABELS = { vscode: "VS Code", cursor: "Cursor" } as const;
type FileRead = { path: string; result: DesktopResultRead } | { path: string; error: string };

/** A read-only view of the project: a lazily loaded tree, file tabs, source with line numbers, and uncommitted changes. */
export function ProjectFilesPanel({ transport, sessionId, projectName, reveal, revision, editors = [], onOpenInEditor, renderMarkdown }: ProjectFilesPanelProps) {
  const [directories, setDirectories] = useState<ReadonlyMap<string, DirectoryState>>(() => new Map());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [tabs, setTabs] = useState<string[]>([]);
  const [active, setActive] = useState<string>();
  const [target, setTarget] = useState<{ path: string; line: number; key: number }>();
  const [filter, setFilter] = useState("");
  const [treeOpen, setTreeOpen] = useState(true);
  const [showChanges, setShowChanges] = useState(false);
  const [preview, setPreview] = useState(false);
  const [changes, setChanges] = useState<readonly DiffFile[]>([]);
  const [read, setRead] = useState<FileRead>();
  const [refresh, setRefresh] = useState(0);
  const [editorError, setEditorError] = useState<string>();
  const requested = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const loadDirectory = useCallback((path: string, force = false) => {
    if (!transport.listProjectDirectory || (requested.current.has(path) && !force)) return;
    requested.current.add(path);
    setDirectories((current) => current.get(path)?.status === "ready" && force ? current : new Map(current).set(path, { status: "loading" }));
    transport.listProjectDirectory(path).then((listing) => {
      if (mounted.current) setDirectories((current) => new Map(current).set(path, { status: "ready", entries: listing.entries, truncated: listing.truncated }));
    }, () => {
      requested.current.delete(path);
      if (mounted.current) setDirectories((current) => new Map(current).set(path, { status: "error", message: "无法读取这个目录" }));
    });
  }, [transport]);

  useEffect(() => { loadDirectory(""); }, [loadDirectory]);

  // Uncommitted changes mark the tree and back「显示更改」.
  useEffect(() => {
    let current = true;
    transport.diff("workspace", sessionId).then((diff) => {
      if (current) setChanges(parseDiff(diff.text, diff.truncated).files);
    }, () => undefined);
    return () => { current = false; };
  }, [transport, sessionId, revision, refresh]);
  const marks = useMemo(() => changeMarks(changes), [changes]);
  const changedDirs = useMemo(() => changedDirectories(marks), [marks]);

  const openFile = useCallback((path: string, line?: number) => {
    setTabs((current) => openTab(current, active, path));
    setActive(path);
    if (line) setTarget({ path, line, key: Date.now() });
  }, [active]);

  // Reveal: open the file and expand the folders above it.
  useEffect(() => {
    if (!reveal) return;
    const folders = ancestorDirectories(reveal.path);
    for (const folder of folders) loadDirectory(folder);
    setExpanded((current) => new Set([...current, ...folders]));
    setTabs((current) => openTab(current, undefined, reveal.path));
    setActive(reveal.path);
    setShowChanges(false);
    setTarget(reveal.line ? { path: reveal.path, line: reveal.line, key: reveal.key } : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a reveal is an event, keyed by `reveal.key`
  }, [reveal?.key]);

  useEffect(() => {
    let current = true;
    setEditorError(undefined);
    setPreview(false);
    if (!active) { setRead(undefined); return; }
    if (!transport.readResult) { setRead({ path: active, error: "当前连接不支持读取文件。" }); return; }
    transport.readResult(active).then((result) => {
      if (current) setRead({ path: active, result });
    }, () => {
      if (current) setRead({ path: active, error: "暂时无法读取这个文件，请稍后重试。" });
    });
    return () => { current = false; };
  }, [transport, active, refresh]);

  const rows = useMemo(() => visibleRows(directories, expanded, filter), [directories, expanded, filter]);
  const toggleDirectory = (path: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else { next.add(path); loadDirectory(path); }
      return next;
    });
  };
  // A filter searches what is loaded; open folders as it narrows so matches below them show.
  useEffect(() => {
    if (!filter.trim()) return;
    for (const row of rows) if (row.kind === "directory" && row.expanded) loadDirectory(row.path);
  }, [filter, rows, loadDirectory]);

  const current = read && read.path === active ? read : undefined;
  const ready = current && "result" in current && current.result.status === "ready" ? current.result : undefined;
  const change = active ? changes.find((file) => file.path === active) : undefined;
  const diffShown = Boolean(showChanges && change);
  const canPreview = !diffShown && ready && (ready.kind === "markdown" || ready.kind === "html");
  const line = target && target.path === active ? target : undefined;
  const root = directories.get("");

  return <section className="project-files" aria-label="项目文件">
    {tabs.length ? <div className="project-files-tabs" role="tablist" aria-label="打开的文件">
      {tabs.map((path) => <span key={path} className="project-files-tab" data-active={path === active ? "" : undefined}>
        <button type="button" role="tab" aria-selected={path === active} title={path} onClick={() => setActive(path)}>
          <FileGlyph path={path} />{path.split("/").at(-1)}
        </button>
        <button type="button" className="project-files-tab-close" aria-label={`关闭 ${path.split("/").at(-1)}`}
          onClick={() => { const next = closeTab(tabs, active, path); setTabs(next.tabs); setActive(next.active); }}><Icon name="close" /></button>
      </span>)}
    </div> : null}
    <div className="project-files-toolbar">
      <button type="button" className="icon-button project-files-tree-toggle" aria-pressed={treeOpen} aria-label={treeOpen ? "隐藏文件树" : "显示文件树"}
        title={treeOpen ? "隐藏文件树" : "显示文件树"} onClick={() => setTreeOpen(!treeOpen)}><Icon name="sidebar" /></button>
      <nav className="project-files-crumbs" aria-label="文件路径">
        <span>{projectName}</span>
        {active ? active.split("/").map((part, index, parts) => <span key={index} data-last={index === parts.length - 1 ? "" : undefined}>{part}</span>) : null}
      </nav>
      <span className="project-files-actions">
        {canPreview ? <span className="project-files-modes" role="group" aria-label="显示方式">
          <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>源码</button>
          <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>预览</button>
        </span> : null}
        {change ? <button type="button" className="project-files-action" aria-pressed={diffShown} onClick={() => setShowChanges(!showChanges)}>显示更改</button> : null}
        {active && onOpenInEditor && ready ? editors.map((app) => <button key={app} type="button" className="project-files-action" title={`在 ${EDITOR_LABELS[app]} 中打开`}
          onClick={() => { setEditorError(undefined); onOpenInEditor(active, line?.line, app).catch(() => setEditorError(`无法在 ${EDITOR_LABELS[app]} 中打开`)); }}>
          <Icon name="external" />{EDITOR_LABELS[app]}</button>) : null}
        <button type="button" className="icon-button" aria-label="刷新" title="刷新" onClick={() => {
          requested.current.clear();
          setDirectories(new Map());
          loadDirectory("", true);
          for (const folder of expanded) loadDirectory(folder, true);
          setRefresh((value) => value + 1);
        }}><Icon name="refresh" /></button>
      </span>
    </div>
    {editorError ? <p className="project-files-status" role="alert">{editorError}</p> : null}
    <div className="project-files-body" data-tree={treeOpen ? "" : undefined}>
      {treeOpen ? <div className="project-files-tree">
        <label className="project-files-filter">
          <Icon name="search" />
          <input type="search" value={filter} placeholder="筛选文件…" aria-label="筛选文件" onChange={(event) => setFilter(event.target.value)} />
        </label>
        <div className="project-files-rows" role="tree" aria-label={projectName}>
          {root?.status === "error" ? <p className="project-files-status" role="alert">{root.message}</p> : null}
          {rows.map((row) => <button key={row.path} type="button" role="treeitem" className="project-files-row"
            aria-expanded={row.kind === "directory" ? row.expanded : undefined} aria-selected={row.path === active}
            data-kind={row.kind} style={{ "--indent": `${row.depth * 14}px` } as CSSProperties} title={row.path}
            onClick={() => row.kind === "directory" ? toggleDirectory(row.path) : openFile(row.path)}>
            {row.kind === "directory" ? <span className="project-files-caret" aria-hidden="true"><Icon name="chevron" /></span> : null}
            {row.kind === "directory" ? <span className="project-files-folder" aria-hidden="true"><Icon name="folder" /></span> : <FileGlyph path={row.path} />}
            <span className="project-files-name">{row.name}</span>
            {row.kind === "file" && marks.get(row.path) ? <ChangeBadge mark={marks.get(row.path)!} /> : null}
            {row.kind === "directory" && changedDirs.has(row.path) ? <span className="project-files-dot" aria-label="包含改动" /> : null}
            {row.state === "error" ? <span className="project-files-row-note">读取失败</span> : null}
          </button>)}
          {truncatedNotes(directories, expanded)}
          {root?.status === "ready" && !rows.length ? <p className="project-files-status">{filter ? "没有匹配的已加载文件" : "这个目录是空的"}</p> : null}
        </div>
      </div> : null}
      <div className="project-files-viewer">
        {!active ? <div className="project-files-empty"><Icon name="files" /><p>从左侧选择一个文件查看</p></div> : null}
        {active && !current ? <p className="project-files-status project-files-loading" role="status">正在读取…</p> : null}
        {current && "error" in current ? <p className="project-files-status" role="alert">{current.error}</p> : null}
        {current && "result" in current && current.result.status === "unavailable" ? <p className="project-files-status" role="status">{unavailableLabel(current.result.reason)}</p> : null}
        {diffShown && change ? <FileDiff file={change} />
          : ready && (ready.kind === "image" || (preview && canPreview))
            ? <div className="project-files-preview"><ResultPreviewContent result={ready} label={active ?? "文件"} {...(renderMarkdown ? { renderMarkdown } : {})} /></div>
            : ready ? <SourceView key={ready.path} content={ready.content} language={fileLanguage(ready.path)} line={line?.line} lineKey={line?.key} /> : null}
      </div>
    </div>
    {ready ? <footer className="project-files-footer">
      {diffShown && change ? `未提交的改动 · +${change.added} −${change.removed}` : ready.kind === "image" ? `${formatBytes(ready.bytes)} · 只读` : `${lineCount(ready.content)} 行 · ${formatBytes(ready.bytes)} · 只读`}
    </footer> : null}
  </section>;
}

function truncatedNotes(directories: ReadonlyMap<string, DirectoryState>, expanded: ReadonlySet<string>): ReactNode {
  const truncated = [...directories].filter(([path, state]) => state.status === "ready" && state.truncated && (path === "" || expanded.has(path)));
  return truncated.length ? <p className="project-files-status">部分目录内容较多，只显示了前 2000 项</p> : null;
}

function FileGlyph({ path }: { path: string }) {
  const badge = fileBadge(path);
  return badge ? <span className="project-files-badge" data-wide={badge.length > 2 ? "" : undefined} aria-hidden="true">{badge}</span>
    : <span className="project-files-file" aria-hidden="true"><Icon name="file" /></span>;
}

function ChangeBadge({ mark }: { mark: ChangeMark }) {
  const label = { M: "已修改", A: "新增", D: "已删除", R: "已重命名" }[mark];
  return <span className="project-files-mark" data-mark={mark} title={label} aria-label={label}>{mark}</span>;
}

const LINE_HEIGHT = 20;
const SOURCE_PADDING = 10;

/** Source with a line-number gutter; a referenced line is marked and scrolled to the middle. */
function SourceView({ content, language, line, lineKey }: { content: string; language: string | undefined; line: number | undefined; lineKey: number | undefined }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => Math.max(1, lineCount(content)), [content]);
  const numbers = useMemo(() => Array.from({ length: lines }, (_, index) => index + 1).join("\n"), [lines]);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    scroller.scrollTop = line ? Math.max(0, SOURCE_PADDING + (line - 1) * LINE_HEIGHT - scroller.clientHeight / 2 + LINE_HEIGHT / 2) : 0;
  }, [line, lineKey]);
  return <div ref={scrollRef} className="project-files-source md" tabIndex={0} aria-label="文件内容" style={{ "--files-line-height": `${LINE_HEIGHT}px` } as CSSProperties}>
    <div className="project-files-source-grid">
      {line && line <= lines ? <span className="project-files-line-mark" style={{ top: SOURCE_PADDING + (line - 1) * LINE_HEIGHT }} aria-hidden="true" /> : null}
      <pre className="project-files-gutter" aria-hidden="true">{numbers}</pre>
      <pre className="project-files-code"><HighlightedCode code={content} language={language} /></pre>
    </div>
  </div>;
}

/** One file's uncommitted changes as a unified diff with old and new line numbers. */
function FileDiff({ file }: { file: DiffFile }) {
  if (file.kind === "binary") return <p className="project-files-status">二进制文件，无法显示改动。</p>;
  return <div className="project-files-diff" tabIndex={0} aria-label="文件改动">
    {file.lines.filter((entry) => entry.kind !== "metadata").map((entry, index) => <div key={index} className="project-files-diff-line" data-kind={entry.kind}>
      <span className="project-files-diff-number">{entry.kind === "hunk" ? "" : entry.oldNumber ?? ""}</span>
      <span className="project-files-diff-number">{entry.kind === "hunk" ? "" : entry.newNumber ?? ""}</span>
      <span className="project-files-diff-sign" aria-hidden="true">{entry.kind === "addition" ? "+" : entry.kind === "deletion" ? "−" : ""}</span>
      <span className="project-files-diff-text">{entry.kind === "hunk" ? entry.text : entry.text.slice(1) || " "}</span>
    </div>)}
  </div>;
}

