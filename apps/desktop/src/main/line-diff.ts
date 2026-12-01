import { structuredPatch } from "diff";

const CONTEXT = 3;
const MAX_LINES = 20_000;
const MAX_EDIT_DISTANCE = 1_000;
const SEARCH_TIMEOUT_MS = 25;
// Include the terminator in each token so a change to the final LF is an edit.
const LINE = /[^\n]*\n|[^\n]+/g;

function lineCount(text: string): number {
  let count = text.length > 0 && !text.endsWith("\n") ? 1 : 0;
  for (let lf = text.indexOf("\n"); lf >= 0; lf = text.indexOf("\n", lf + 1)) count++;
  return count;
}

// Start is one-based. An empty range names the line just before it.
function range(start: number, count: number): string {
  if (count === 0) return `${start - 1},0`;
  return count === 1 ? String(start) : `${start},${count}`;
}

function prefixedBlock(text: string, prefix: string): string {
  const terminated = text.endsWith("\n");
  const body = terminated ? text.slice(0, -1) : text;
  return prefix + body.replaceAll("\n", "\n" + prefix) + (terminated ? "" : "\n\\ No newline at end of file");
}

/** Unified hunks for a single file, without file headers or a final framing LF. */
export function renderUnifiedDiff(oldText: string, newText: string): string {
  if (oldText === newText) return "";
  const oldCount = lineCount(oldText);
  const newCount = lineCount(newText);

  function replacement(): string {
    const output = [`@@ -${range(1, oldCount)} +${range(1, newCount)} @@`];
    if (oldCount) output.push(prefixedBlock(oldText, "-"));
    if (newCount) output.push(prefixedBlock(newText, "+"));
    return output.join("\n");
  }
  if (Math.max(oldCount, newCount) > MAX_LINES || Math.abs(oldCount - newCount) > MAX_EDIT_DISTANCE) {
    return replacement();
  }

  const oldLines = oldText.match(LINE) ?? [];
  const newLines = newText.match(LINE) ?? [];
  const shorter = Math.min(oldCount, newCount);
  let prefix = 0;
  while (prefix < shorter && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shorter - prefix && oldLines[oldCount - suffix - 1] === newLines[newCount - suffix - 1]) suffix++;

  const oldEnd = oldCount - suffix;
  const newEnd = newCount - suffix;
  const patch = structuredPatch(
    "", "", oldLines.slice(prefix, oldEnd).join(""), newLines.slice(prefix, newEnd).join(""),
    undefined, undefined, { context: CONTEXT, maxEditLength: MAX_EDIT_DISTANCE, timeout: SEARCH_TIMEOUT_MS },
  );
  if (!patch) return replacement();

  const output: string[] = [];
  for (const [index, hunk] of patch.hunks.entries()) {
    // Only the outside hunks border the common prefix/suffix trimmed before Myers.
    const before = index === 0 ? Math.min(prefix, CONTEXT) : 0;
    const after = index === patch.hunks.length - 1 ? Math.min(suffix, CONTEXT) : 0;
    const oldRange = range(prefix + hunk.oldStart - before, hunk.oldLines + before + after);
    const newRange = range(prefix + hunk.newStart - before, hunk.newLines + before + after);
    output.push(`@@ -${oldRange} +${newRange} @@`);
    if (before) output.push(prefixedBlock(oldLines.slice(prefix - before, prefix).join(""), " "));
    output.push(hunk.lines.join("\n"));
    if (after) output.push(prefixedBlock(oldLines.slice(oldEnd, oldEnd + after).join(""), " "));
  }
  return output.join("\n");
}
