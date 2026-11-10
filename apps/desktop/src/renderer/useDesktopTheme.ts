import { useLayoutEffect, useRef, useState } from "react";
import {
  applyDesktopAppearance,
  parseDesktopAppearance,
  type DesktopAppearance,
} from "./theme.js";

export function useDesktopTheme() {
  const [appearance, setAppearance] = useState(() => parseDesktopAppearance({
    theme: document.documentElement.dataset.theme,
    palette: document.documentElement.dataset.palette,
    font: document.documentElement.dataset.font,
    textSize: document.documentElement.dataset.textSize,
  }));
  const latest = useRef(appearance);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const revision = useRef(0);

  useLayoutEffect(() => applyDesktopAppearance(appearance), [appearance]);

  const changeAppearance = async (patch: Partial<DesktopAppearance>) => {
    const currentRevision = ++revision.current;
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setAppearance(next);
    setSaving(true);
    setSaveFailed(false);
    try {
      await window.chiliDesktop.invoke({ type: "appearance.set", ...next });
    } catch {
      if (currentRevision === revision.current) setSaveFailed(true);
    } finally {
      if (currentRevision === revision.current) setSaving(false);
    }
  };

  return { appearance, changeAppearance, saveFailed, saving };
}
