import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { common, createLowlight } from "lowlight";
import type { ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

const lowlight = createLowlight(common);
const ALIASES: Readonly<Record<string, string>> = {
  "c++": "cpp", sh: "bash", zsh: "bash", shell: "bash", console: "bash", shellsession: "bash",
  jsonc: "json", json5: "json", tsx: "typescript", mts: "typescript", cts: "typescript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  html: "xml", vue: "xml", svelte: "xml", svg: "xml", toml: "ini", golang: "go", rs: "rust", py: "python", rb: "ruby",
  yml: "yaml", md: "markdown", patch: "diff", kt: "kotlin", cs: "csharp", "objective-c": "objectivec", text: "plaintext", txt: "plaintext",
};
/** Highlighting a huge block costs more than it helps. */
const MAX_HIGHLIGHT_CHARS = 120_000;

export function resolveLanguage(language: string): string | undefined {
  const name = language.trim().toLowerCase();
  if (lowlight.registered(name)) return name;
  const alias = ALIASES[name];
  return alias && lowlight.registered(alias) ? alias : undefined;
}

/** Class-based tokens (`hljs-*`), so colours come from our stylesheet, not inline styles. */
export function highlightToReact(code: string, language: string): ReactNode | undefined {
  const resolved = resolveLanguage(language);
  if (!resolved || resolved === "plaintext" || code.length > MAX_HIGHLIGHT_CHARS) return undefined;
  try {
    return toJsxRuntime(lowlight.highlight(resolved, code), { Fragment, jsx, jsxs });
  } catch {
    return undefined;
  }
}
