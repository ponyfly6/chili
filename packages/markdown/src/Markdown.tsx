import type { Element, ElementContent } from "hast";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import { createElement, memo, useMemo, type ComponentProps, type ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import remend from "remend";
import { codeFenceClosed, splitBlocks, tooCostlyToParse } from "./blocks.js";
import { CodeBlock } from "./CodeBlock.js";
import { BlockCompleteContext, useMarkdownHost } from "./host.js";
import { MathView } from "./MathView.js";
import { MermaidBlock } from "./MermaidBlock.js";
import { normalizeMarkdown } from "./normalize.js";
import { containsHtml, htmlSupport, markdownToHast } from "./pipeline.js";
import { useLazyModule } from "./lazy.js";

export interface MarkdownProps {
  text: string;
  /** The text is still arriving: its last block may be incomplete. */
  streaming?: boolean | undefined;
  className?: string | undefined;
  /** Shifts heading levels down so `#` fits inside a chat transcript. */
  headingOffset?: 0 | 1 | 2 | undefined;
}

type WithNode<Props> = Props & { node?: Element | undefined };

function classList(element: Element): string[] {
  const value: unknown = element.properties.className;
  return Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(/\s+/) : [];
}

function textContent(nodes: readonly ElementContent[]): string {
  return nodes.map((node) => node.type === "text" ? node.value : node.type === "element" ? textContent(node.children) : "").join("");
}

function Pre({ node, children }: WithNode<ComponentProps<"pre">>) {
  const code = node?.children.find((child): child is Element => child.type === "element" && child.tagName === "code");
  if (!code) return <pre>{children}</pre>;
  const classes = classList(code);
  const text = textContent(code.children).replace(/\n$/, "");
  if (classes.includes("math-display")) return <MathView tex={text} display />;
  const language = classes.find((name) => name.startsWith("language-"))?.slice("language-".length);
  if (language?.toLowerCase() === "mermaid") return <MermaidBlock source={text} />;
  return <CodeBlock code={text} language={language} />;
}

function Code({ node, children, className }: WithNode<ComponentProps<"code">>) {
  if (node && classList(node).includes("math-inline")) return <MathView tex={textContent(node.children)} display={false} />;
  return <code className={className}>{children}</code>;
}

function Anchor({ node, children, href, ...props }: WithNode<ComponentProps<"a">>) {
  const host = useMarkdownHost();
  const file = (props as Record<string, unknown>)["data-chili-file"];
  if (typeof file === "string") {
    const line = Number((props as Record<string, unknown>)["data-chili-line"]) || undefined;
    if (!host.openFile) return <span className="md-file-ref">{children}</span>;
    const reference = { path: file, ...(line ? { line } : {}) };
    // A link with its own words (`[恢复调度](src/x.ts:314)`) gets a file-type badge; a path
    // written as code already says what it is.
    const named = !(node?.children.length === 1 && node.children[0]!.type === "element" && node.children[0]!.tagName === "code");
    return <a href="#" className="md-file-link" data-named={named ? "" : undefined} title={`在文件面板打开 ${file}${line ? `:${line}` : ""}`}
      onClick={(event) => { event.preventDefault(); host.openFile!(reference); }}>{named ? <FileBadge path={file} /> : null}{children}</a>;
  }
  if (!href) return <span className="md-link-text">{children}</span>;
  if (href.startsWith("#")) return <a href={href}>{children}</a>;
  return <a href={href} target="_blank" rel="noreferrer noopener" title={href}>{children}</a>;
}

const BADGES: Record<string, string> = {
  ts: "TS", tsx: "TS", mts: "TS", cts: "TS", js: "JS", jsx: "JS", mjs: "JS", cjs: "JS", json: "{}", md: "MD", markdown: "MD",
  py: "PY", rs: "RS", go: "GO", css: "CSS", html: "<>", htm: "<>", sh: "SH", yml: "YML", yaml: "YML", toml: "TOML", sql: "SQL", swift: "SW", java: "JV", kt: "KT",
};

export function fileBadge(path: string): string | undefined {
  const name = path.split(/[\\/]/).at(-1) ?? "";
  const extension = name.includes(".") ? name.split(".").at(-1)!.toLowerCase() : "";
  return BADGES[extension];
}

function FileBadge({ path }: { path: string }) {
  const badge = fileBadge(path);
  return badge
    ? <span className="md-file-badge" data-wide={badge.length > 2 ? "" : undefined} aria-hidden="true">{badge}</span>
    : <span className="md-file-badge md-file-badge-generic" aria-hidden="true" />;
}

function Image({ node: _node, src, alt, ...props }: WithNode<ComponentProps<"img">>) {
  const external = (props as Record<string, unknown>)["data-external-src"];
  const label = alt?.trim() || "图片";
  if (src) return <img className="md-image" src={src} alt={label} loading="lazy" />;
  if (typeof external === "string") {
    return <a className="md-image-link" href={external} target="_blank" rel="noreferrer noopener" title={external}>图片：{label}</a>;
  }
  return <span className="md-image-link">图片：{label}</span>;
}

function Table({ node: _node, ...props }: WithNode<ComponentProps<"table">>) {
  return <div className="md-table-wrap"><table {...props} /></div>;
}

function Input({ node: _node, checked, type }: WithNode<ComponentProps<"input">>) {
  if (type !== "checkbox") return null;
  return <input type="checkbox" checked={Boolean(checked)} disabled readOnly />;
}

const componentCache = new Map<number, Components>();
function componentsFor(offset: number): Components {
  let components = componentCache.get(offset);
  if (components) return components;
  const heading = (level: number) => ({ node: _node, ...props }: WithNode<ComponentProps<"h1">>) =>
    createElement(`h${Math.min(6, level + offset)}`, props);
  components = {
    a: Anchor, code: Code, img: Image, input: Input, pre: Pre, table: Table,
    h1: heading(1), h2: heading(2), h3: heading(3), h4: heading(4), h5: heading(5), h6: heading(6),
  } as Components;
  componentCache.set(offset, components);
  return components;
}

/** Closes dangling emphasis, code and links in a block that is still streaming. */
export function repairStreamingBlock(block: string): string {
  return remend(block, { linkMode: "text-only", images: false, inlineKatex: false, katex: true, htmlTags: true });
}

const MarkdownBlock = memo(function MarkdownBlock({ text, complete, headingOffset }: { text: string; complete: boolean; headingOffset: number }) {
  // Re-parse once the HTML parser arrives for a block that uses tags.
  const html = useLazyModule(htmlSupport, containsHtml(text));
  const content = useMemo((): ReactNode => {
    if (tooCostlyToParse(text)) return <p className="md-raw">{text}</p>;
    // A folded answer must not flash open while the HTML parser loads.
    if (!html && /<details\b/i.test(text)) return null;
    try {
      return toJsxRuntime(markdownToHast(text), { Fragment, jsx, jsxs, components: componentsFor(headingOffset), passNode: true, ignoreInvalidStyle: true });
    } catch {
      return <p className="md-raw">{text}</p>;
    }
  }, [text, headingOffset, html]);
  return <BlockCompleteContext.Provider value={complete}>{content}</BlockCompleteContext.Provider>;
});

/**
 * Sanitized GitHub-flavoured Markdown. Blocks are parsed and memoized
 * independently, so while a reply streams only its last block re-renders.
 */
export const Markdown = memo(function Markdown({ text, streaming = false, className, headingOffset = 0 }: MarkdownProps) {
  const blocks = useMemo(() => splitBlocks(normalizeMarkdown(text)), [text]);
  return <div className={className ? `md ${className}` : "md"}>
    {blocks.map((block, index) => {
      const live = streaming && index === blocks.length - 1;
      return <MarkdownBlock key={index} text={live ? repairStreamingBlock(block) : block}
        complete={!live || codeFenceClosed(block)} headingOffset={headingOffset} />;
    })}
  </div>;
});
