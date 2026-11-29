import { useEffect, useState } from "react";

/** Keep one display clock only while its document is visible. */
export function watchVisibleClock(doc: Pick<Document, "hidden" | "addEventListener" | "removeEventListener">, tick: () => void): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const update = (): void => {
    clearInterval(timer);
    if (!doc.hidden) {
      tick();
      timer = setInterval(tick, 1_000);
    }
  };
  doc.addEventListener("visibilitychange", update);
  update();
  return () => {
    clearInterval(timer);
    doc.removeEventListener("visibilitychange", update);
  };
}

export function useVisibleClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (active) return watchVisibleClock(document, () => setNow(Date.now()));
  }, [active]);
  return now;
}
