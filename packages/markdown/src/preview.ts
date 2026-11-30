/** One-line plain text for previews (e.g. the conversation rail), bounded to `limit` characters. */
export function markdownPreviewText(text: string, limit: number): string {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence)) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1]!;
      lines.push(/mermaid/i.test(line) ? "[图表]" : "[代码]");
      continue;
    }
    lines.push(line.replace(/^\s*(?:>\s*)*/, "").replace(/^\s*(?:#{1,6}|[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, ""));
  }
  const plain = lines.join(" ")
    .replace(/<\/?(?:details|summary|kbd|sub|sup|ins|del|mark|br)\b[^>]*>/gi, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\$\$([^$]+)\$\$/g, "$1")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/\[!(?:note|tip|important|warning|caution)\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= limit) return plain;
  return `${Array.from(plain).slice(0, Math.max(0, limit - 1)).join("").trimEnd()}…`;
}
