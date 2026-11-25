/**
 * Git's wildmatch() with WM_PATHNAME, as used by `includeIf "gitdir:"` and
 * `includeIf "onbranch:"`: `*` and `?` stop at `/`, `**` spans directories only
 * as a whole path segment, `[...]` classes support `!`/`^` negation, ranges and
 * POSIX `[:class:]` names, and `\` escapes the next character.
 */
export function wildmatch(pattern: string, text: string, options: { caseInsensitive?: boolean } = {}): boolean {
  const source = wildmatchRegexSource(pattern);
  if (source === undefined) return false;
  return new RegExp(source, options.caseInsensitive ? "iu" : "u").test(text);
}

function wildmatchRegexSource(pattern: string): string | undefined {
  let out = "^";
  let index = 0;
  while (index < pattern.length) {
    const character = pattern[index]!;
    if (character === "\\") {
      const escaped = pattern[index + 1];
      if (escaped === undefined) return undefined;
      out += escapeRegex(escaped);
      index += 2;
      continue;
    }
    if (character === "*") {
      let end = index;
      while (pattern[end] === "*") end += 1;
      const atSegmentStart = index === 0 || pattern[index - 1] === "/";
      const atSegmentEnd = end === pattern.length || pattern[end] === "/";
      if (end - index >= 2 && atSegmentStart && atSegmentEnd) {
        if (end === pattern.length) {
          out += ".*";
          index = end;
        } else {
          // `**/` matches zero or more whole directories.
          out += "(?:.*/)?";
          index = end + 1;
        }
      } else {
        out += "[^/]*";
        index = end;
      }
      continue;
    }
    if (character === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }
    if (character === "[") {
      const parsed = parseClass(pattern, index);
      if (!parsed) return undefined;
      out += parsed.source;
      index = parsed.end;
      continue;
    }
    out += escapeRegex(character);
    index += 1;
  }
  return `${out}$`;
}

const POSIX_CLASSES: Record<string, string> = {
  alnum: "A-Za-z0-9",
  alpha: "A-Za-z",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: " \\t\\n\\r\\f\\v",
  upper: "A-Z",
  xdigit: "0-9A-Fa-f",
};

function parseClass(pattern: string, start: number): { source: string; end: number } | undefined {
  let index = start + 1;
  let negate = false;
  if (pattern[index] === "!" || pattern[index] === "^") {
    negate = true;
    index += 1;
  }
  let body = "";
  let first = true;
  while (index < pattern.length) {
    const character = pattern[index]!;
    if (character === "]" && !first) {
      // A class never matches `/` under WM_PATHNAME.
      const source = negate ? `[^/${body}]` : `(?:(?!/)[${body}])`;
      return { source: body.length === 0 && !negate ? "(?!)" : source, end: index + 1 };
    }
    first = false;
    if (character === "[" && pattern[index + 1] === ":") {
      const close = pattern.indexOf(":]", index + 2);
      if (close < 0) return undefined;
      const name = pattern.slice(index + 2, close);
      const expansion = POSIX_CLASSES[name];
      if (expansion === undefined) return undefined;
      body += expansion;
      index = close + 2;
      continue;
    }
    if (character === "\\") {
      const escaped = pattern[index + 1];
      if (escaped === undefined) return undefined;
      body += escapeClass(escaped);
      index += 2;
      continue;
    }
    if (pattern[index + 1] === "-" && pattern[index + 2] !== undefined && pattern[index + 2] !== "]") {
      let upper = pattern[index + 2]!;
      let next = index + 3;
      if (upper === "\\") {
        const escaped = pattern[index + 3];
        if (escaped === undefined) return undefined;
        upper = escaped;
        next = index + 4;
      }
      if (upper < character) return undefined;
      body += `${escapeClass(character)}-${escapeClass(upper)}`;
      index = next;
      continue;
    }
    body += escapeClass(character);
    index += 1;
  }
  return undefined;
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.\/]/g, "\\$&");
}

function escapeClass(value: string): string {
  return value.replace(/[\\\]\[^-]/g, "\\$&");
}
