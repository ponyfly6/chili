import { useEffect, useMemo, useState } from "react";
import { copyText, useBlockComplete, useMarkdownHost } from "./host.js";
import { CheckIcon, CopyIcon } from "./icons.js";
import { lazyModule, useLazyModule } from "./lazy.js";

export const highlighter = lazyModule(() => import("./highlight.js"));

/** Finished blocks longer than this start collapsed; a block watched while streaming stays open. */
export const COLLAPSED_CODE_LINES = 24;

export function CopyButton({ text, label = "复制", compact = false }: { text: string; label?: string; compact?: boolean }) {
  const host = useMarkdownHost();
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 1600);
    return () => clearTimeout(timer);
  }, [state]);
  const text_ = state === "done" ? "已复制" : state === "failed" ? "复制失败" : label;
  return <button type="button" className="md-tool-button" aria-label={label} title={label}
    onClick={() => { copyText(host, text).then(() => setState("done"), () => setState("failed")); }}>
    {state === "done" ? <CheckIcon /> : <CopyIcon />}
    {compact ? null : <span>{text_}</span>}
  </button>;
}

function lineCount(code: string): number {
  let lines = 1;
  for (let index = code.indexOf("\n"); index !== -1; index = code.indexOf("\n", index + 1)) lines += 1;
  return lines;
}

/** Highlighted source for hosts that lay code out themselves (e.g. a file viewer with line numbers). */
export function HighlightedCode({ code, language }: { code: string; language?: string | undefined }) {
  const module = useLazyModule(highlighter, Boolean(language));
  const highlighted = useMemo(() => module && language ? module.highlightToReact(code, language) : undefined, [module, code, language]);
  return <code className={language ? `hljs language-${language}` : "hljs"}>{highlighted ?? code}</code>;
}

export function CodeBlock({ code, language }: { code: string; language?: string | undefined }) {
  const complete = useBlockComplete();
  const [expanded, setExpanded] = useState(() => !complete);
  const module = useLazyModule(highlighter, Boolean(language));
  const highlighted = useMemo(() => module && language ? module.highlightToReact(code, language) : undefined, [module, code, language]);
  const lines = useMemo(() => lineCount(code), [code]);
  const collapsible = lines > COLLAPSED_CODE_LINES;
  const collapsed = collapsible && !expanded;
  return <div className="md-code" data-collapsed={collapsed ? "" : undefined}>
    <div className="md-code-bar">
      <span className="md-code-lang">{language || "text"}</span>
      <CopyButton text={code} />
    </div>
    <pre><code className={language ? `hljs language-${language}` : "hljs"}>{highlighted ?? code}</code></pre>
    {collapsible ? <button type="button" className="md-code-toggle" aria-expanded={!collapsed} onClick={() => setExpanded(!expanded)}>
      {collapsed ? `展开全部 ${lines} 行` : "收起"}
    </button> : null}
  </div>;
}
