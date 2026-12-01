import { useRef, useState, type PointerEvent } from "react";

interface SidebarResizeHandleProps {
  width: number;
  minWidth: number;
  maxWidth: number;
  onResize: (width: number) => void;
  onReset: () => void;
  /** The side the resized pane grows towards: the left sidebar grows right, a right-hand panel grows left. */
  grows?: "right" | "left";
  className?: string;
  label?: string;
  controls?: string;
  title?: string;
  /** Called once a drag ends, with the final width (e.g. to remember it). */
  onCommit?: (width: number) => void;
}

export function SidebarResizeHandle({ width, minWidth, maxWidth, onResize, onReset, grows = "right", className = "sidebar-resize-handle",
  label = "调整侧边栏宽度", controls = "workspace-sidebar", title = "拖动调整侧边栏宽度，双击恢复默认", onCommit }: SidebarResizeHandleProps) {
  const sign = grows === "right" ? 1 : -1;
  const latest = useRef(width);
  latest.current = width;
  const drag = useRef<{ pointerId: number; x: number; width: number } | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const resize = (next: number) => {
    const clamped = Math.round(Math.min(maxWidth, Math.max(minWidth, next)));
    latest.current = clamped;
    onResize(clamped);
    return clamped;
  };
  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = undefined;
    setDragging(false);
    onCommit?.(latest.current);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  return <div
    className={className}
    role="separator"
    tabIndex={0}
    aria-label={label}
    aria-orientation="vertical"
    aria-controls={controls}
    aria-valuemin={minWidth}
    aria-valuemax={maxWidth}
    aria-valuenow={width}
    aria-valuetext={`${width} 像素`}
    title={title}
    data-dragging={dragging}
    onPointerDown={(event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, x: event.clientX, width };
      setDragging(true);
    }}
    onPointerMove={(event) => {
      const start = drag.current;
      if (start?.pointerId === event.pointerId) resize(start.width + sign * (event.clientX - start.x));
    }}
    onPointerUp={finishDrag}
    onPointerCancel={finishDrag}
    onLostPointerCapture={() => {
      if (drag.current) onCommit?.(latest.current);
      drag.current = undefined;
      setDragging(false);
    }}
    onDoubleClick={onReset}
    onKeyDown={(event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const step = event.shiftKey ? 24 : 8;
      switch (event.key) {
        case "ArrowLeft": onCommit?.(resize(width - sign * step)); break;
        case "ArrowRight": onCommit?.(resize(width + sign * step)); break;
        case "Home": onCommit?.(resize(minWidth)); break;
        case "End": onCommit?.(resize(maxWidth)); break;
        case "Enter": onReset(); break;
        default: return;
      }
      event.preventDefault();
    }}
  />;
}
