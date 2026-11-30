import type { Element, ElementContent, Root } from "hast";
import { visit } from "unist-util-visit";

export const CALLOUT_LABELS = {
  note: "注意",
  tip: "提示",
  important: "重要",
  warning: "警告",
  caution: "危险",
} as const;

type CalloutKind = keyof typeof CALLOUT_LABELS;
const MARKER = /^\s*\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)?/i;

function firstElement(children: readonly ElementContent[]): Element | undefined {
  return children.find((child): child is Element => child.type === "element");
}

/** GitHub alerts (`> [!NOTE]`) become labelled callouts. Runs after sanitize. */
export function rehypeCallouts() {
  return (tree: Root) => {
    visit(tree, "element", (node: Element) => {
      if (node.tagName !== "blockquote") return;
      const paragraph = firstElement(node.children);
      const lead = paragraph?.tagName === "p" ? paragraph.children[0] : undefined;
      if (!paragraph || lead?.type !== "text") return;
      const match = MARKER.exec(lead.value);
      if (!match) return;
      const kind = match[1]!.toLowerCase() as CalloutKind;
      lead.value = lead.value.slice(match[0].length);
      // A hard break (remark-breaks) may follow the marker line.
      if (!lead.value) {
        paragraph.children.shift();
        const br = paragraph.children[0];
        if (br?.type === "element" && br.tagName === "br") paragraph.children.shift();
        const rest = paragraph.children[0];
        if (rest?.type === "text") rest.value = rest.value.replace(/^\n/, "");
      }
      if (!paragraph.children.length) node.children.splice(node.children.indexOf(paragraph), 1);
      node.tagName = "div";
      node.properties = { className: ["md-callout", `md-callout-${kind}`], role: "note" };
      node.children = [
        { type: "element", tagName: "div", properties: { className: ["md-callout-title"] },
          children: [{ type: "element", tagName: "span", properties: { className: ["md-callout-icon"], ariaHidden: "true" }, children: [] },
            { type: "text", value: CALLOUT_LABELS[kind] }] },
        { type: "element", tagName: "div", properties: { className: ["md-callout-body"] }, children: node.children },
      ];
    });
  };
}
