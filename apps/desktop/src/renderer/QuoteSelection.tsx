import { useCallback, useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { normalizeQuoteText, type QuoteSource } from "./composer-quotes.js";
import "./quote-selection.css";

interface Candidate { text: string; source: QuoteSource; left: number; top: number }

const BUTTON_GAP = 8;
const BUTTON_HEIGHT = 32;

function quoteSourceOf(node: Node | null, root: HTMLElement): HTMLElement | null {
  const element = node instanceof HTMLElement ? node : node?.parentElement ?? null;
  const source = element?.closest<HTMLElement>("[data-quote-source]") ?? null;
  return source && root.contains(source) ? source : null;
}

/** The current selection when it lies within one finished reply or reasoning block of this timeline. */
function readCandidate(root: HTMLElement): Candidate | undefined {
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
  const range = selection.getRangeAt(0);
  const source = quoteSourceOf(range.startContainer, root);
  if (!source || source !== quoteSourceOf(range.endContainer, root)) return undefined;
  const text = normalizeQuoteText(selection.toString());
  if (!text) return undefined;
  const rects = range.getClientRects();
  const end = rects[rects.length - 1] ?? range.getBoundingClientRect();
  // Prefer just above the end of the selection; drop below it near the top edge.
  const top = end.top - BUTTON_HEIGHT - BUTTON_GAP >= 0 ? end.top - BUTTON_HEIGHT - BUTTON_GAP : end.bottom + BUTTON_GAP;
  return { text, source: source.dataset.quoteSource === "reasoning" ? "reasoning" : "reply",
    left: Math.max(8, Math.min(end.right - 36, window.innerWidth - 88)), top };
}

/** A floating 引用 action for text selected in finished replies and reasoning. */
export function QuoteSelection({ rootRef, onQuote }: { rootRef: RefObject<HTMLElement | null>; onQuote: (text: string, source: QuoteSource) => void }) {
  const [candidate, setCandidate] = useState<Candidate>();
  const update = useCallback(() => {
    const root = rootRef.current;
    setCandidate(root ? readCandidate(root) : undefined);
  }, [rootRef]);

  useEffect(() => {
    let pointerSelecting = false;
    let frame = 0;
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(update); };
    // While dragging the action would chase the pointer; show it once the gesture ends.
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest(".quote-selection-action")) return;
      pointerSelecting = true;
      setCandidate(undefined);
    };
    const onPointerUp = () => { pointerSelecting = false; schedule(); };
    const onSelectionChange = () => { if (!pointerSelecting) schedule(); };
    const onScroll = () => schedule();
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [update]);

  if (!candidate) return null;
  return createPortal(<button type="button" className="quote-selection-action" style={{ left: candidate.left, top: candidate.top }}
    // Keep the selection while the press lands on the action.
    onMouseDown={(event) => event.preventDefault()}
    onClick={() => {
      onQuote(candidate.text, candidate.source);
      rootRef.current?.ownerDocument.getSelection()?.removeAllRanges();
      setCandidate(undefined);
    }}>
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h4v4c0 3-1.5 5-4 6M14 7h4v4c0 3-1.5 5-4 6" /></svg>
    引用
  </button>, document.body);
}
