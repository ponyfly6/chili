import { useEffect, useState } from "react";
import { parseDiff, summarizeDiff, type DiffSummary } from "./diff-model.js";
import type { FileChangeTarget } from "./latest-file-change.js";
import type { ControlTransport } from "./transport.js";

/** Summarize the latest file-changing turn once the session settles; running turns keep the last summary. */
export function useTurnChanges(
  transport: Pick<ControlTransport, "diff">,
  target: FileChangeTarget | undefined,
  revision: string,
  enabled: boolean,
): DiffSummary | undefined {
  const key = target ? JSON.stringify([target.sessionId, target.turnId, revision]) : "";
  const [loaded, setLoaded] = useState<{ key: string; summary?: DiffSummary }>();
  useEffect(() => {
    if (!target || !enabled) return;
    let current = true;
    transport.diff("turn", target.sessionId, target.turnId).then((result) => {
      if (current) setLoaded({ key, summary: summarizeDiff(parseDiff(result.text, result.truncated)) });
    }, () => {
      if (current) setLoaded({ key });
    });
    return () => { current = false; };
  // The key captures the target identity; transport changes with the project and so does the target.
  }, [key, enabled, transport]);
  return loaded?.key === key ? loaded.summary : undefined;
}
