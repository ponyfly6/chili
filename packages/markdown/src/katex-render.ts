import { fromHtml } from "hast-util-from-html";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import katex from "katex";
import type { ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

/**
 * KaTeX HTML is converted to React elements instead of injected, so its
 * inline sizing styles are applied through CSSOM and pass `style-src 'self'`.
 */
export function renderTex(tex: string, display: boolean): ReactNode {
  const html = katex.renderToString(tex, {
    displayMode: display,
    throwOnError: false,
    output: "htmlAndMathml",
    strict: "ignore",
    trust: false,
    maxSize: 40,
    maxExpand: 400,
  });
  return toJsxRuntime(fromHtml(html, { fragment: true }), { Fragment, jsx, jsxs, ignoreInvalidStyle: true });
}
