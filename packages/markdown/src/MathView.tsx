import { useMemo } from "react";
import { lazyModule, useLazyModule } from "./lazy.js";

export const mathRenderer = lazyModule(() => import("./katex-render.js"));

/** Shows the TeX source until KaTeX has loaded, then the typeset formula. */
export function MathView({ tex, display }: { tex: string; display: boolean }) {
  const module = useLazyModule(mathRenderer);
  const rendered = useMemo(() => {
    if (!module) return undefined;
    try { return module.renderTex(tex, display); } catch { return undefined; }
  }, [module, tex, display]);
  if (display) {
    return rendered
      ? <div className="md-math md-math-display">{rendered}</div>
      : <pre className="md-math-source"><code>{tex}</code></pre>;
  }
  return rendered ? <span className="md-math md-math-inline">{rendered}</span> : <code className="md-math-source">{tex}</code>;
}
