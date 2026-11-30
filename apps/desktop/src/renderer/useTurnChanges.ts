import { useEffect, useState } from "react";
import { parseDiff, summarizeDiff, type DiffSummary } from "./diff-model.js";
import type { FileChangeTarget } from "./latest-file-change.js";
import type { ControlTransport } from "./transport.js";

/**
 * The last summary per turn. Revisiting a task shows its change card in the first frame while it
 * revalidates, instead of growing the transcript a moment later.
 */
const RECENT_SUMMARIES = 32;
const recentSummaries = new Map<string, DiffSummary | undefined>();
function rememberSummary(turn: string, summary: DiffSummary | undefined): void {
  recentSummaries.delete(turn);
  recentSummaries.set(turn, summary);
  if (recentSummaries.size > RECENT_SUMMARIES) recentSummaries.delete(recentSummaries.keys().next().value!);
}

/** Summarize the latest file-changing turn once the session settles; running turns keep the last summary. */
export function useTurnChanges(
  transport: Pick<ControlTransport, "diff">,
  target: FileChangeTarget | undefined,
  revision: string,
  enabled: boolean,
): DiffSummary | undefined {
  const key = target ? JSON.stringify([target.sessionId, target.turnId, revision]) : "";
  const turn = target ? JSON.stringify([target.sessionId, target.turnId]) : "";
  const [loaded, setLoaded] = useState<{ key: string; summary?: DiffSummary }>();
  useEffect(() => {
    if (!target || !enabled) return;
    let current = true;
    transport.diff("turn", target.sessionId, target.turnId).then((result) => {
      const summary = summarizeDiff(parseDiff(result.text, result.truncated));
      rememberSummary(turn, summary);
      if (current) setLoaded({ key, summary });
    }, () => {
      if (current) setLoaded({ key });
    });
    return () => { current = false; };
  // The key captures the target identity; transport changes with the project and so does the target.
  }, [key, enabled, transport]);
  return loaded?.key === key ? loaded.summary : turn ? recentSummaries.get(turn) : undefined;
}
