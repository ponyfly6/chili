const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Rewrites model output into the dialect the parser understands, without
 * touching fenced code:
 * - `<details>` bodies get the blank lines CommonMark needs to parse Markdown
 *   inside them (GitHub shows `**B**` literally without them);
 * - `\( … \)`, `\[ … \]` and a lone `$$…$$` line become remark-math syntax.
 */
export function normalizeMarkdown(input: string): string {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fence: { char: string; size: number } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (fence) {
      out.push(line);
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.size) fence = undefined;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[1]![0] === "`" && line.slice(open[0].length).includes("`"))) {
      fence = { char: open[1]![0]!, size: open[1]!.length };
      out.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (trimmed === "\\[" || trimmed === "\\]") {
      // A function replacement: "$$" in a replacement string means a single "$".
      out.push(line.replace(trimmed, () => "$$"));
      continue;
    }
    const wholeDisplay = /^(\s*)(?:\\\[(.+)\\\]|\$\$(.+)\$\$)\s*$/.exec(line);
    if (wholeDisplay && !(wholeDisplay[3] ?? "").includes("$$")) {
      const indent = wholeDisplay[1] ?? "";
      out.push(`${indent}$$`, `${indent}${(wholeDisplay[2] ?? wholeDisplay[3] ?? "").trim()}`, `${indent}$$`);
      continue;
    }

    const converted = convertInlineMath(line);
    if (/^\s*<\/details>/i.test(converted) && out.length > 0 && out.at(-1)!.trim() !== "") out.push("");
    out.push(converted);
    if (/<\/summary>\s*$/i.test(converted) && (lines[index + 1] ?? "").trim() !== "") out.push("");
  }
  return out.join("\n");
}

/** `\(x\)` and `\[x\]` outside inline code become `$$x$$`. */
function convertInlineMath(line: string): string {
  if (!line.includes("\\(") && !line.includes("\\[")) return line;
  let result = "";
  let cursor = 0;
  const code = /(`+)[\s\S]*?\1/g;
  for (const match of line.matchAll(code)) {
    result += replaceDelimiters(line.slice(cursor, match.index)) + match[0];
    cursor = match.index + match[0].length;
  }
  return result + replaceDelimiters(line.slice(cursor));
}

function replaceDelimiters(text: string): string {
  return text
    .replace(/\\\((.+?)\\\)/g, (_match, tex: string) => `$$${tex}$$`)
    .replace(/\\\[(.+?)\\\]/g, (_match, tex: string) => `$$${tex}$$`);
}
