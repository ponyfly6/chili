import type { Element, ElementContent, Root, Text } from "hast";
import { visitParents, SKIP } from "unist-util-visit-parents";

export interface FileReference { path: string; line?: number; column?: number }

const SEGMENT = String.raw`\.?[\w@()+~-][\w@().+~-]*`;
const PREFIX = String.raw`(?:[A-Za-z]:[\\/]|~/|\.{1,2}/|/)?`;
const LOCATION = String.raw`(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L?\d+)?)?`;
/** A path with at least one directory and a file extension, plus an optional line. */
const PATH_SOURCE = String.raw`${PREFIX}(?:${SEGMENT}[\\/])+${SEGMENT}\.[A-Za-z0-9]{1,12}${LOCATION}`;
const WHOLE_PATH = new RegExp(String.raw`^${PATH_SOURCE}$`);
const PATH_IN_TEXT = new RegExp(String.raw`(?<![\w/\\.:@-])${PATH_SOURCE}(?![\w/\\-]|\.[A-Za-z0-9])`, "g");
const DOMAIN_FIRST = /^[\w-]+(?:\.[\w-]+)+\//;

function reference(match: RegExpExecArray | RegExpMatchArray): FileReference | undefined {
  const raw = match[0];
  if (raw.includes("://") || (DOMAIN_FIRST.test(raw) && !/^[./~]/.test(raw))) return undefined;
  const location = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/.exec(raw);
  const path = location ? raw.slice(0, location.index) : raw;
  const line = match[1] ?? match[3];
  return { path, ...(line ? { line: Number(line) } : {}), ...(match[2] ? { column: Number(match[2]) } : {}) };
}

/** Parses a whole string such as `src/app.ts:42` or `./a/b.md#L3`. */
export function parseFileReference(value: string): FileReference | undefined {
  const match = WHOLE_PATH.exec(value.trim());
  return match ? reference(match) : undefined;
}

/** Link targets that name a local file rather than a URL. */
export function fileReferenceFromHref(href: string): FileReference | undefined {
  if (href.startsWith("#") || (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^file:\/\//i.test(href) && !/^[A-Za-z]:[\\/]/.test(href))) return undefined;
  let value = href;
  if (/^file:\/\//i.test(value)) {
    try { value = decodeURIComponent(new URL(value).pathname); } catch { return undefined; }
  } else {
    try { value = decodeURIComponent(value); } catch { /* keep the raw value */ }
  }
  const location = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L?\d+)?)$/.exec(value);
  const path = location ? value.slice(0, location.index) : value.replace(/#.*$/, "");
  if (!path || /[\u0000-\u001f]/.test(path)) return undefined;
  const line = location?.[1] ?? location?.[3];
  return { path, ...(line ? { line: Number(line) } : {}), ...(location?.[2] ? { column: Number(location[2]) } : {}) };
}

function fileLink(reference: FileReference, children: ElementContent[]): Element {
  return {
    type: "element",
    tagName: "a",
    properties: {
      dataChiliFile: reference.path,
      ...(reference.line ? { dataChiliLine: String(reference.line) } : {}),
    },
    children,
  };
}

function textOf(node: Element): string | undefined {
  if (node.children.length !== 1 || node.children[0]!.type !== "text") return undefined;
  return node.children[0]!.value;
}

function splitText(node: Text): ElementContent[] | undefined {
  const pieces: ElementContent[] = [];
  let cursor = 0;
  for (const match of node.value.matchAll(PATH_IN_TEXT)) {
    const found = reference(match);
    if (!found) continue;
    if (match.index > cursor) pieces.push({ type: "text", value: node.value.slice(cursor, match.index) });
    pieces.push(fileLink(found, [{ type: "text", value: match[0] }]));
    cursor = match.index + match[0].length;
  }
  if (!pieces.length) return undefined;
  if (cursor < node.value.length) pieces.push({ type: "text", value: node.value.slice(cursor) });
  return pieces;
}

/**
 * Runs after sanitize: local paths in links, inline code and prose become
 * `data-chili-file` links the host can open (e.g. in the desktop file panel).
 */
export function rehypeFileReferences() {
  return (tree: Root) => {
    visitParents(tree, (node, ancestors) => {
      if (node.type === "element") {
        if (node.tagName === "pre") return SKIP;
        if (node.tagName === "a") {
          const href = typeof node.properties.href === "string" ? node.properties.href : undefined;
          const found = href ? fileReferenceFromHref(href) : undefined;
          if (found) {
            delete node.properties.href;
            node.properties.dataChiliFile = found.path;
            if (found.line) node.properties.dataChiliLine = String(found.line);
          }
          return SKIP;
        }
        if (node.tagName === "code") {
          const text = textOf(node);
          const found = text ? parseFileReference(text) : undefined;
          const parent = ancestors.at(-1);
          if (found && parent && "children" in parent) {
            const index = parent.children.indexOf(node as never);
            if (index >= 0) parent.children[index] = fileLink(found, [node]) as never;
          }
          return SKIP;
        }
        return undefined;
      }
      if (node.type === "text") {
        const parent = ancestors.at(-1);
        if (!parent || !("children" in parent)) return undefined;
        const pieces = splitText(node);
        if (!pieces) return undefined;
        const index = parent.children.indexOf(node as never);
        (parent.children as ElementContent[]).splice(index, 1, ...pieces);
        return [SKIP, index + pieces.length] as const;
      }
      return undefined;
    });
  };
}
