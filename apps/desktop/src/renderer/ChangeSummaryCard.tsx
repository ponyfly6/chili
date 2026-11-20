import type { DiffSummary } from "./diff-model.js";
import "./change-summary-card.css";

const VISIBLE_FILES = 5;

export function ChangeSummaryCard({ summary, onOpen }: { summary: DiffSummary; onOpen: () => void }) {
  const hidden = summary.files.length - VISIBLE_FILES;
  return <section className="change-summary-card" aria-label="本轮改动">
    <header>
      <strong>改动了 {summary.files.length} 个文件</strong>
      <span className="change-summary-added">+{summary.added}</span>
      <span className="change-summary-removed">−{summary.removed}</span>
      <button type="button" onClick={onOpen}>查看改动</button>
    </header>
    <ul>{summary.files.slice(0, VISIBLE_FILES).map((file) => <li key={file.path}>
      <button type="button" title={file.path} onClick={onOpen}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h7l4 4v13H7z" /><path d="M14 3.5v4h4" /></svg>
        <span className="change-summary-path">{file.path}</span>
        <span className="change-summary-added">+{file.added}</span>
        <span className="change-summary-removed">−{file.removed}</span>
      </button>
    </li>)}</ul>
    {hidden > 0 ? <p>还有 {hidden} 个文件</p> : null}
  </section>;
}
