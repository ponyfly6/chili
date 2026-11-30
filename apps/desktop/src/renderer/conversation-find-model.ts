/** A match inside one text node: which node, and where in it. */
export interface TextMatch { node: number; start: number; end: number }

export const MAX_FIND_MATCHES = 1_000;

/** Case-insensitive matches of `query` across text nodes, in document order. */
export function findTextMatches(texts: readonly string[], query: string, limit = MAX_FIND_MATCHES): TextMatch[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const matches: TextMatch[] = [];
  for (let node = 0; node < texts.length && matches.length < limit; node += 1) {
    const haystack = texts[node]!.toLocaleLowerCase();
    // Lower-casing can change length for a few scripts; skip such nodes rather than misplace ranges.
    if (haystack.length !== texts[node]!.length) continue;
    for (let start = haystack.indexOf(needle); start !== -1 && matches.length < limit; start = haystack.indexOf(needle, start + needle.length)) {
      matches.push({ node, start, end: start + needle.length });
    }
  }
  return matches;
}

/** After the content changes, stay on the match nearest to where the reader was. */
export function nearestMatchIndex(previousOffset: number | undefined, offsets: readonly number[]): number {
  if (!offsets.length) return -1;
  if (previousOffset === undefined) return offsets.length - 1;
  let best = 0;
  for (let index = 1; index < offsets.length; index += 1) {
    if (Math.abs(offsets[index]! - previousOffset) < Math.abs(offsets[best]! - previousOffset)) best = index;
  }
  return best;
}

export function findCountLabel(index: number, total: number, limited: boolean): string {
  if (!total) return "无结果";
  return `${index + 1}/${total}${limited ? "+" : ""}`;
}
