import type { Break, Nodes, Paragraph, Parents, PhrasingContent, Root, RootContent, Text } from "mdast";

/** A tag, a comment, or an unterminated comment at the end of streaming text. */
const HTML_TOKEN = /<!--[\s\S]*?(?:-->|$)|<\/?([A-Za-z][A-Za-z0-9-]*)(?:[^"'<>]|"[^"]*"|'[^']*')*>/g;

const PHRASING_PARENTS = new Set(["paragraph", "heading", "emphasis", "strong", "delete", "link", "linkReference", "tableCell"]);

type HtmlKind = "allowed" | "unknown" | "mixed";

function classify(html: string, allowed: ReadonlySet<string>): HtmlKind {
  let known = false;
  let unknown = false;
  for (const match of html.matchAll(HTML_TOKEN)) {
    const name = match[1];
    if (name === undefined || allowed.has(name.toLowerCase())) known = true;
    else unknown = true;
  }
  // Declarations, processing instructions and CDATA match nothing above.
  if (!known && !unknown) return "unknown";
  return unknown ? (known ? "mixed" : "unknown") : "allowed";
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function literal(value: string): PhrasingContent[] {
  const nodes: PhrasingContent[] = [];
  value.split("\n").forEach((line, index) => {
    if (index > 0) nodes.push({ type: "break" } satisfies Break);
    if (line) nodes.push({ type: "text", value: line } satisfies Text);
  });
  return nodes;
}

function rewrite(parent: Parents, allowed: ReadonlySet<string>): void {
  const phrasing = PHRASING_PARENTS.has(parent.type);
  const next: Nodes[] = [];
  for (const child of parent.children as Nodes[]) {
    if (child.type !== "html") {
      if ("children" in child) rewrite(child, allowed);
      next.push(child);
      continue;
    }
    const kind = classify(child.value, allowed);
    if (kind === "allowed") {
      next.push(child);
    } else if (kind === "mixed") {
      // Keep allowed markup (e.g. <details>) working; show the rest literally.
      child.value = child.value.replace(HTML_TOKEN, (match, name?: string) =>
        name !== undefined && !allowed.has(name.toLowerCase()) ? escapeHtml(match) : match);
      next.push(child);
    } else if (phrasing) {
      next.push(...literal(child.value));
    } else {
      next.push({ type: "paragraph", children: literal(child.value) } satisfies Paragraph);
    }
  }
  (parent as { children: Nodes[] }).children = next;
}

/**
 * Raw HTML the sanitizer would delete is rendered as text instead, so prose
 * such as `Array<string>` or `<custom-tag>` is never silently swallowed.
 */
export function remarkUnknownHtmlAsText(allowed: ReadonlySet<string>) {
  return (tree: Root) => {
    rewrite(tree, allowed);
    return tree as Root & { children: RootContent[] };
  };
}
