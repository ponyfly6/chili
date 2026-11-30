import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { currentTurnIndex, RAIL_MIN_TURNS, railLayout, tickLength, tickY, turnAt, type RailTurn } from "./conversation-rail-model.js";
import { messageTime } from "./conversation-timeline-model.js";
import { useTimelineScroll } from "./TimelineViewport.js";
import "./conversation-rail.css";

const CARD_DELAY_MS = 120;
const MIN_TIMELINE_WIDTH = 640;
/** The reading position: a turn is current once its section reaches this far into the view. */
const READING_OFFSET = 96;

function findSection(viewport: HTMLElement, id: string): HTMLElement | null {
  return viewport.querySelector<HTMLElement>(`section[data-work-id="${CSS.escape(id)}"]`);
}

function flash(section: HTMLElement): void {
  section.removeAttribute("data-rail-target");
  void section.offsetWidth;
  section.setAttribute("data-rail-target", "");
  setTimeout(() => section.removeAttribute("data-rail-target"), 1600);
}

/**
 * A column of ticks along the conversation's left edge, one per request. Moving
 * along it scrubs through turns with a preview card; clicking jumps there, loading
 * older history first when the turn is not on screen yet.
 */
export function ConversationRail({ turns, loadThrough }: { turns: readonly RailTurn[]; loadThrough?: ((messageId: string) => Promise<void>) | undefined }) {
  const scroll = useTimelineScroll();
  const railRef = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ height: 0, usable: false });
  const [hovered, setHovered] = useState<number>();
  const [cardVisible, setCardVisible] = useState(false);
  const [current, setCurrent] = useState<number>();
  const [focusIndex, setFocusIndex] = useState<number>();
  const cardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const turnKey = turns.map((turn) => turn.id).join("|");
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  useLayoutEffect(() => {
    const rail = railRef.current;
    const viewport = scroll?.viewport();
    if (!rail || !viewport) return;
    const update = () => setSize({
      height: rail.clientHeight,
      usable: viewport.clientWidth >= MIN_TIMELINE_WIDTH && viewport.scrollHeight > viewport.clientHeight + 40,
    });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(rail);
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    return () => observer.disconnect();
  }, [scroll]);

  useEffect(() => {
    const viewport = scroll?.viewport();
    if (!viewport) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const index = new Map(turnsRef.current.map((turn, position) => [turn.id, position]));
      const probe = viewport.getBoundingClientRect().top + READING_OFFSET;
      const positions: number[] = [];
      const tops: number[] = [];
      for (const section of Array.from(viewport.querySelectorAll<HTMLElement>("section[data-work-id]"))) {
        const position = index.get(section.dataset.workId ?? "");
        if (position === undefined) continue;
        positions.push(position);
        tops.push(section.getBoundingClientRect().top);
      }
      const at = currentTurnIndex(tops, probe);
      setCurrent(at === undefined ? undefined : positions[at]);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    viewport.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    return () => { viewport.removeEventListener("scroll", schedule); observer.disconnect(); cancelAnimationFrame(frame); };
  }, [scroll, turnKey]);

  useEffect(() => () => clearTimeout(cardTimer.current), []);

  const jump = useCallback(async (turn: RailTurn) => {
    const viewport = scroll?.viewport();
    if (!scroll || !viewport) return;
    let section = findSection(viewport, turn.id);
    if (section) {
      scroll.reveal(section);
      flash(section);
      return;
    }
    if (!loadThrough) return;
    await loadThrough(turn.messageId);
    // Wait for the loaded turn to render, then move there without animating across new content.
    for (let attempt = 0; attempt < 30 && !section; attempt += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      section = findSection(viewport, turn.id);
    }
    if (section) {
      scroll.reveal(section, "auto");
      flash(section);
    }
  }, [loadThrough, scroll]);

  const visible = size.usable && turns.length >= RAIL_MIN_TURNS;
  useEffect(() => {
    if (!visible) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || !event.metaKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
      const list = turnsRef.current;
      const from = current ?? list.length - 1;
      const target = list[Math.min(list.length - 1, Math.max(0, from + (event.key === "ArrowUp" ? -1 : 1)))];
      if (!target) return;
      event.preventDefault();
      void jump(target);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [current, jump, visible]);

  const layout = useMemo(() => railLayout(turns.length, size.height), [turns.length, size.height]);
  const sample = layout.spacing > 0 && layout.spacing < 5 ? Math.ceil(5 / layout.spacing) : 1;

  function hover(index: number | undefined) {
    setHovered(index);
    clearTimeout(cardTimer.current);
    if (index === undefined) cardTimer.current = setTimeout(() => setCardVisible(false), CARD_DELAY_MS);
    else if (!cardVisible) cardTimer.current = setTimeout(() => setCardVisible(true), CARD_DELAY_MS);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLElement>, index: number) {
    const next = event.key === "ArrowUp" ? index - 1 : event.key === "ArrowDown" ? index + 1 : event.key === "Home" ? 0 : event.key === "End" ? turns.length - 1 : undefined;
    if (next === undefined) {
      if (event.key === "Escape") { hover(undefined); (event.currentTarget as HTMLElement).blur(); }
      return;
    }
    event.preventDefault();
    const clamped = Math.min(turns.length - 1, Math.max(0, next));
    setFocusIndex(clamped);
    railRef.current?.querySelector<HTMLElement>(`[data-rail-index="${clamped}"]`)?.focus();
  }

  const tabStop = focusIndex ?? current ?? turns.length - 1;
  const cardTurn = hovered !== undefined && cardVisible ? turns[hovered] : undefined;
  const cardTop = hovered !== undefined ? Math.min(Math.max(tickY(hovered, layout), 56), Math.max(56, size.height - 56)) : 0;

  return <nav ref={railRef} className="conversation-rail" data-visible={visible ? "" : undefined} aria-label="对话目录" aria-hidden={visible ? undefined : true}
    onPointerMove={(event) => {
      if (event.pointerType === "touch") return;
      const top = railRef.current?.getBoundingClientRect().top ?? 0;
      hover(turnAt(event.clientY - top, turns.length, layout));
    }}
    onPointerLeave={() => hover(undefined)}
    onClick={(event) => {
      // Mouse clicks go to the scrubbed turn; keyboard activation (detail 0) is handled per tick.
      if (event.detail === 0 || hovered === undefined) return;
      const turn = turns[hovered];
      if (turn) void jump(turn);
    }}>
    {visible ? turns.map((turn, index) => {
      const near = hovered !== undefined && Math.abs(index - hovered) <= 2;
      if (index % sample !== 0 && !near && index !== current && index !== tabStop) return null;
      const state = index === hovered ? "hovered" : near ? "near" : index === current ? "current" : undefined;
      return <button key={turn.id} type="button" className="conversation-rail-tick" data-rail-index={index} data-state={state}
        tabIndex={index === tabStop ? 0 : -1} aria-current={index === current ? "location" : undefined}
        aria-label={`第 ${index + 1} 轮：${turn.prompt}`}
        style={{ top: tickY(index, layout), width: tickLength(index, hovered, current) }}
        onFocus={() => { setFocusIndex(index); hover(index); }} onBlur={() => hover(undefined)}
        onKeyDown={(event) => onKeyDown(event, index)}
        onClick={(event) => { if (event.detail === 0) { event.stopPropagation(); void jump(turn); } }} />;
    }) : null}
    {visible && cardTurn && hovered !== undefined ? <div className="conversation-rail-card" style={{ top: cardTop }} role="tooltip">
      <strong>{cardTurn.prompt}</strong>
      {cardTurn.reply ? <p>{cardTurn.reply}</p> : <p className="conversation-rail-pending">还没有回复</p>}
      <small>第 {hovered + 1} 轮 · {messageTime(cardTurn.createdAt)}</small>
    </div> : null}
  </nav>;
}
