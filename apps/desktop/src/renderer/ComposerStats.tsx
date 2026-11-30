import { useEffect, useId, useRef, useState } from "react";
import type { SessionUsageStats } from "@chili/protocol";
import type { ControlTransport } from "./transport.js";
import { contextRatio, statsDetailGroups, statsStripSegments } from "./composer-stats-model.js";
import "./composer-stats.css";

/** Recently shown or prefetched stats, so a task switch shows its strip in the first frame. */
const knownStats = new Map<string, SessionUsageStats>();
const KNOWN_STATS = 64;
function rememberStats(sessionId: string, value: SessionUsageStats): void {
  knownStats.delete(sessionId);
  knownStats.set(sessionId, value);
  if (knownStats.size > KNOWN_STATS) knownStats.delete(knownStats.keys().next().value!);
}

export function hasSessionStats(sessionId: string): boolean {
  return knownStats.has(sessionId);
}

/** Read a task's stats ahead of opening it (hover, or while the switch is held). */
export function prefetchSessionStats(transport: ControlTransport, sessionId: string): Promise<void> {
  if (!transport.sessionStats) return Promise.resolve();
  return transport.sessionStats({ sessionId }).then((value) => rememberStats(sessionId, value), () => undefined);
}

/**
 * Re-read when the snapshot changes, throttled like the history refresh: while a task runs at
 * most about once a second, so a streaming reply does not become a query per delta.
 */
export function useSessionStats(transport: ControlTransport, sessionId: string | undefined, revision: unknown, running: boolean): SessionUsageStats | undefined {
  const [stats, setStats] = useState<{ sessionId: string; value: SessionUsageStats }>();
  const transportRef = useRef(transport);
  const sessionRef = useRef(sessionId);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  transportRef.current = transport;
  sessionRef.current = sessionId;
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!sessionId || !transportRef.current.sessionStats || timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      const current = sessionRef.current;
      if (!current) return;
      transportRef.current.sessionStats?.({ sessionId: current })
        .then((value) => {
          rememberStats(current, value);
          if (sessionRef.current === current) setStats({ sessionId: current, value });
        }, () => undefined);
    }, running ? 1000 : 250);
  }, [sessionId, revision, running]);
  if (!sessionId) return undefined;
  return stats && stats.sessionId === sessionId ? stats.value : knownStats.get(sessionId);
}

export function ComposerStats({ stats }: { stats: SessionUsageStats }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const segments = statsStripSegments(stats);
  const ratio = contextRatio(stats);
  return <>
    <button type="button" className="composer-stats" popoverTarget={id} aria-expanded={open} aria-label={`用量统计：${segments.pace}，${segments.tokens}${segments.context ? `，上下文 ${segments.context}` : ""}`}>
      <span className="composer-stats-item">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7v5l3 2M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM10 2h4" /></svg>{segments.pace}
      </span>
      <span className="composer-stats-item">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3Zm0 0v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" /></svg>{segments.tokens}
      </span>
      {ratio !== undefined ? <span className="composer-stats-item">
        <svg className="composer-stats-ring" data-level={ratio >= 0.9 ? "high" : ratio >= 0.7 ? "medium" : undefined} viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="7" />
          <circle cx="10" cy="10" r="7" pathLength="100" strokeDasharray={`${Math.max(ratio * 100, 1.5)} 100`} transform="rotate(-90 10 10)" />
        </svg>上下文 {segments.context}
      </span> : null}
    </button>
    <div id={id} popover="auto" className="composer-stats-detail" role="group" aria-label="用量详情"
      onToggle={(event) => setOpen(event.newState === "open")}>
      {statsDetailGroups(stats).map((group, index) => <dl key={index}>
        {group.map((row) => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}{row.note ? <small>{row.note}</small> : null}</dd></div>)}
      </dl>)}
    </div>
  </>;
}
