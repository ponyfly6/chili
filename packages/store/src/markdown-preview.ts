/** A single-line preview, bounded in UTF-16 units without splitting surrogate pairs. */
export function markdownPreview(text: string, limit: number, hasMore = false): string {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const marker = /^\s*(?:(?:>\s*)+)?(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
    } else if (marker) {
      fence = marker[1];
      lines.push("[代码]");
    } else {
      lines.push(line.replace(/^\s*(?:>\s*)*/u, "").replace(/^(?:#{1,6}|[-+*]|\d+[.)])\s+/u, ""));
    }
  }
  const plain = lines.join(" ").replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\*\*|__|`|~~/gu, "")
    .replace(/(?<![\p{L}\p{N}])([*_])([^\s].*?)\1(?![\p{L}\p{N}])/gu, "$2")
    .replace(/\s+/gu, " ").trim();
  if (!hasMore && plain.length <= limit) return plain;
  const prefix = plain.slice(0, Math.max(0, limit - 1)).replace(/[\uD800-\uDBFF]$/u, "").trimEnd();
  return limit > 0 ? prefix + "…" : "";
}
