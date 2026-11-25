import { useState } from "react";
import type { DesktopProcessList, DesktopProcessRow } from "./process-list-model.js";
import "./process-list.css";

/** Background processes with their grants; running ones can be stopped (design §5.2). */
export function ProcessList({ list, stop }: {
  list: DesktopProcessList;
  /** Absent when this runtime cannot stop processes from the desktop. */
  stop?: ((row: DesktopProcessRow) => Promise<void>) | undefined;
}) {
  const [stopping, setStopping] = useState<Record<string, true>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  if (list.rows.length === 0) {
    return <p className="process-list-empty">这个会话没有后台进程。开发服务器等长时间运行的命令会在这里显示。</p>;
  }
  return <section className="process-list" aria-label="后台进程">
    <p className="process-list-summary">{list.running} 个运行中，共 {list.rows.length} 个</p>
    <ul>
      {list.rows.map((row) => <li key={`${row.sessionId}:${row.id}`} className={`process-list-row${row.running ? " is-running" : ""}${row.failed ? " is-failed" : ""}`}>
        <div className="process-list-main">
          <code title={row.fullCommand}>{row.command}</code>
          <span className="process-list-status">{row.statusText}</span>
        </div>
        <div className="process-list-meta">
          <span>开始于 {row.startedLabel}</span>
          <span>{row.owner}</span>
          {row.lease ? <span className="process-list-lease">授权：{row.lease}</span> : null}
        </div>
        {errors[row.id] ? <p className="field-error" role="alert">{errors[row.id]}</p> : null}
        {row.running && stop ? <button type="button" className="secondary" aria-label={`停止 ${row.command}`} disabled={Boolean(stopping[row.id])}
          onClick={() => {
            setStopping((current) => ({ ...current, [row.id]: true }));
            setErrors((current) => { const next = { ...current }; delete next[row.id]; return next; });
            void stop(row).catch((cause: unknown) => setErrors((current) => ({ ...current, [row.id]: cause instanceof Error ? cause.message : String(cause) })))
              .finally(() => setStopping((current) => { const next = { ...current }; delete next[row.id]; return next; }));
          }}>{stopping[row.id] ? "正在停止…" : "停止"}</button> : null}
      </li>)}
    </ul>
  </section>;
}
