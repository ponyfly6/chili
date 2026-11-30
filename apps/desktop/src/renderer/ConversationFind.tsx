import { useCallback, useEffect, useRef, useState } from "react";
import { findCountLabel, findTextMatches, MAX_FIND_MATCHES, nearestMatchIndex } from "./conversation-find-model.js";
import { useTimelineScroll } from "./TimelineViewport.js";
import "./conversation-find.css";

const ALL = "chili-find";
const CURRENT = "chili-find-current";
const SKIP = "button, svg, script, style, textarea, input, .conversation-rail, .md-code-bar, [aria-hidden='true']";

/** The registry is map-like; the DOM lib without DOM.Iterable omits those methods. */
type HighlightMap = { set(name: string, highlight: Highlight): void; delete(name: string): boolean };
function highlights(): HighlightMap | undefined {
  return typeof CSS !== "undefined" && "highlights" in CSS ? CSS.highlights as unknown as HighlightMap : undefined;
}

function collectRanges(root: HTMLElement, query: string): Range[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => node.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  return findTextMatches(nodes.map((node) => node.data), query).map((match) => {
    const range = document.createRange();
    range.setStart(nodes[match.node]!, match.start);
    range.setEnd(nodes[match.node]!, match.end);
    return range;
  });
}

/** Opens collapsed answers and work groups so the current match can be seen. */
function revealContainers(range: Range): void {
  for (let element = range.startContainer.parentElement; element; element = element.parentElement) {
    if (element instanceof HTMLDetailsElement && !element.open) element.open = true;
  }
}

/** ⌘F: find text in the loaded conversation, highlighted with the CSS Custom Highlight API. */
export function ConversationFind() {
  const scroll = useTimelineScroll();
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [ranges, setRanges] = useState<Range[]>([]);
  const [index, setIndex] = useState(-1);
  const lastOffset = useRef<number | undefined>(undefined);

  const close = useCallback(() => {
    setOpen(false);
    highlights()?.delete(ALL);
    highlights()?.delete(CURRENT);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setOpen(true);
        requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select(); });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); close(); };
  }, [close]);

  const revealRange = useCallback((range: Range) => {
    revealContainers(range);
    const viewport = scroll?.viewport();
    if (!viewport) return;
    requestAnimationFrame(() => {
      const offset = range.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      scroll?.revealOffset(viewport.scrollTop + offset - viewport.clientHeight / 2);
      lastOffset.current = viewport.clientHeight / 2;
    });
  }, [scroll]);

  // Search now, and again whenever the conversation changes while the bar is open.
  useEffect(() => {
    const content = scroll?.viewport()?.querySelector<HTMLElement>(".timeline-content");
    if (!open || !content) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      const next = query.trim() ? collectRanges(content, query) : [];
      const viewportTop = scroll?.viewport()?.getBoundingClientRect().top ?? 0;
      const offsets = next.map((range) => range.getBoundingClientRect().top - viewportTop);
      const fresh = lastOffset.current === undefined;
      const nearest = nearestMatchIndex(lastOffset.current, offsets);
      setRanges(next);
      setIndex(nearest);
      // A new query moves to its match; later content updates keep the reader where they are.
      if (fresh && next[nearest]) revealRange(next[nearest]);
    };
    timer = setTimeout(run, 120);
    const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(run, 400); });
    observer.observe(content, { childList: true, subtree: true, characterData: true });
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, [open, query, scroll, revealRange]);

  useEffect(() => {
    const registry = highlights();
    if (!registry || !open) return;
    registry.set(ALL, new Highlight(...ranges));
    const current = ranges[index];
    if (current) registry.set(CURRENT, new Highlight(current));
    else registry.delete(CURRENT);
  }, [index, open, ranges]);

  function go(next: number) {
    if (!ranges.length) return;
    const wrapped = (next + ranges.length) % ranges.length;
    revealRange(ranges[wrapped]!);
    setIndex(wrapped);
  }

  if (!open) return null;
  return <div className="conversation-find" role="search" aria-label="在对话中查找">
    <input ref={inputRef} type="search" value={query} placeholder="在对话中查找" aria-label="查找内容"
      onChange={(event) => { lastOffset.current = undefined; setQuery(event.target.value); }}
      onKeyDown={(event) => {
        if (event.key === "Enter") { event.preventDefault(); go(index + (event.shiftKey ? -1 : 1)); }
        else if (event.key === "Escape") { event.preventDefault(); close(); }
      }} />
    <span className="conversation-find-count" aria-live="polite">{query.trim() ? findCountLabel(Math.max(0, index), ranges.length, ranges.length >= MAX_FIND_MATCHES) : ""}</span>
    <button type="button" aria-label="上一个" disabled={!ranges.length} onClick={() => go(index - 1)}>↑</button>
    <button type="button" aria-label="下一个" disabled={!ranges.length} onClick={() => go(index + 1)}>↓</button>
    <button type="button" aria-label="关闭查找" onClick={close}>✕</button>
  </div>;
}
