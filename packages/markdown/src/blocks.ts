const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** HTML containers whose Markdown body spans blank lines. */
const CONTAINER_OPEN = /<(details|div|section|table|blockquote|figure|pre)\b[^>]*>/gi;
const CONTAINER_CLOSE = /<\/(details|div|section|table|blockquote|figure|pre)\s*>/gi;
const MATH_FENCE = /^ {0,3}\$\$\s*$/;
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
/** Footnotes and reference definitions resolve across the whole document. */
const DOCUMENT_SCOPED = /\[\^[^\]\n]+\]|^ {0,3}\[[^\]\n]+\]:[ \t]/m;

function containerBalance(line: string): number {
  if (!line.includes("<")) return 0;
  return (line.match(CONTAINER_OPEN)?.length ?? 0) - (line.match(CONTAINER_CLOSE)?.length ?? 0);
}

/** After a blank line, does `line` still belong to the construct that ended with `previous`? */
function continues(previous: string, line: string): boolean {
  const listContext = LIST_ITEM.test(previous) || /^[ \t]/.test(previous);
  return listContext && (/^[ \t]/.test(line) || LIST_ITEM.test(line));
}

/**
 * Splits Markdown at top-level blank lines into blocks that parse the same on
 * their own, so a streaming reply only re-parses its last block. Fenced code,
 * `$$` math, HTML containers such as `<details>`, HTML comments and loose lists
 * stay whole; documents with footnotes or reference links are not split.
 * One linear pass over the lines: model output can never make it slow.
 */
export function splitBlocks(text: string): string[] {
  if (!text.trim()) return [];
  if (DOCUMENT_SCOPED.test(text)) return [text];
  const lines = text.split("\n");
  const blocks: string[] = [];
  let start = 0;
  let hasContent = false;
  let fence: { char: string; size: number } | undefined;
  let math = false;
  let depth = 0;
  let comment = false;
  let afterBlank = false;
  let previous = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (fence) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.size) fence = undefined;
      continue;
    }
    if (!line.trim()) {
      if (!math && depth === 0 && !comment) afterBlank = true;
      continue;
    }
    if (afterBlank && hasContent && !continues(previous, line)) {
      blocks.push(`${lines.slice(start, index).join("\n")}\n`);
      start = index;
    }
    afterBlank = false;
    hasContent = true;
    previous = line;
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[1]![0] === "`" && line.slice(open[0].length).includes("`"))) {
      fence = { char: open[1]![0]!, size: open[1]!.length };
      continue;
    }
    if (MATH_FENCE.test(line)) math = !math;
    depth = Math.max(0, depth + containerBalance(line));
    if (comment) comment = !line.includes("-->");
    else if (line.includes("<!--")) comment = !line.slice(line.lastIndexOf("<!--")).includes("-->");
  }
  blocks.push(lines.slice(start).join("\n"));
  return blocks;
}

/** True when a block that opens a code fence also closes it. */
export function codeFenceClosed(block: string): boolean {
  const lines = block.replace(/\s+$/, "").split("\n");
  const open = FENCE_OPEN.exec(lines[0] ?? "");
  if (!open) return true;
  const marker = open[1]!;
  for (const line of lines.slice(1)) {
    const close = FENCE_CLOSE.exec(line);
    if (close && close[1]![0] === marker[0] && close[1]!.length >= marker.length) return true;
  }
  return false;
}

const COSTLY_DELIMITERS = /[*_>]/g;

/**
 * Emphasis and quote markers in bulk make Markdown parsing superlinear; such a
 * block is shown as plain text rather than freezing the interface.
 */
export function tooCostlyToParse(block: string): boolean {
  if (FENCE_OPEN.test(block)) return block.length > 500_000;
  if (block.length > 150_000) return true;
  if (block.length < 2_000) return false;
  return (block.match(COSTLY_DELIMITERS)?.length ?? 0) / block.length > 0.25;
}
