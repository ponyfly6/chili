import type { Element, Root } from "hast";
import type { Root as MdastRoot } from "mdast";
import rehypeSanitize from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified, type Plugin } from "unified";
import { visit } from "unist-util-visit";
import { rehypeCallouts } from "./callouts.js";
import { rehypeFileReferences } from "./file-refs.js";
import { inlineImageSource, safeExternalHref } from "./links.js";
import { allowedTagNames, sanitizeSchema } from "./schema.js";
import { remarkUnknownHtmlAsText } from "./unknown-html.js";
import { lazyModule } from "./lazy.js";

/** The last trusted pass: links either open safely, act as file references, or become text. */
function rehypeUrlPolicy() {
  return (tree: Root) => {
    visit(tree, "element", (node: Element) => {
      if (node.tagName === "a") {
        const href = node.properties.href;
        if (typeof href !== "string" || node.properties.dataChiliFile !== undefined) {
          delete node.properties.href;
          return;
        }
        const safe = href.startsWith("#") ? href : safeExternalHref(href);
        if (safe) node.properties.href = safe;
        else delete node.properties.href;
      } else if (node.tagName === "img") {
        const src = typeof node.properties.src === "string" ? node.properties.src : undefined;
        const inline = inlineImageSource(src);
        const external = src && !inline ? safeExternalHref(src) : undefined;
        delete node.properties.src;
        if (inline) node.properties.src = inline;
        if (external) node.properties.dataExternalSrc = external;
      }
    });
  };
}

/** `HTTPS://x` is as valid as `https://x`; sanitize compares schemes case-sensitively. */
function remarkLowercaseSchemes() {
  return (tree: MdastRoot) => {
    visit(tree, (node) => {
      if ((node.type === "link" || node.type === "image" || node.type === "definition") && typeof node.url === "string") {
        node.url = node.url.replace(/^[a-z][a-z0-9+.-]*:/i, (scheme) => scheme.toLowerCase());
      }
    });
  };
}

type RehypeRaw = Plugin<[], Root>;

function createProcessor(rehypeRaw?: RehypeRaw) {
  const base = unified()
    .use(remarkParse)
    .use(remarkGfm, { singleTilde: false })
    .use(remarkCjkFriendly)
    .use(remarkCjkFriendlyGfmStrikethrough)
    // A single `$` is far more often a shell variable or a price than math.
    .use(remarkMath, { singleDollarTextMath: false })
    .use(remarkBreaks)
    .use(remarkLowercaseSchemes)
    .use(remarkUnknownHtmlAsText, allowedTagNames)
    .use(remarkRehype, { allowDangerousHtml: true, footnoteLabel: "脚注", footnoteBackLabel: "返回正文" });
  // Without rehype-raw, allowed HTML stays as raw nodes, which sanitize removes.
  return (rehypeRaw ? base.use(rehypeRaw) : base)
    .use(rehypeSanitize, sanitizeSchema)
    .use(rehypeCallouts)
    .use(rehypeFileReferences)
    .use(rehypeUrlPolicy)
    .freeze();
}

const plainProcessor = createProcessor();
let htmlProcessor: ReturnType<typeof createProcessor> | undefined;

/**
 * The HTML parser (parse5) is most of the renderer's weight and only matters
 * for replies that use tags such as <details>, so it loads on first need.
 */
export const htmlSupport = lazyModule(async () => {
  const { default: rehypeRaw } = await import("rehype-raw");
  htmlProcessor = createProcessor(rehypeRaw as RehypeRaw);
  return true as const;
});

export function containsHtml(markdown: string): boolean {
  return /<\/?[A-Za-z][\w-]*(?:\s[^<>]*)?\/?>|<!--/.test(markdown);
}

/** Parses one Markdown block into a sanitized HAST tree. */
export function markdownToHast(markdown: string): Root {
  const processor = htmlProcessor && containsHtml(markdown) ? htmlProcessor : plainProcessor;
  return processor.runSync(processor.parse(markdown)) as Root;
}
