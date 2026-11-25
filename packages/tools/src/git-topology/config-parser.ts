/**
 * A side-effect-free parser for Git's config file syntax (git-config(1)
 * "CONFIGURATION FILE"). It never runs Git, so reading a repository's
 * configuration cannot execute fsmonitor, hooks, pagers or credential helpers.
 *
 * Supported: `[section]`, `[section "subsection"]` (with `\"`/`\\` escapes),
 * deprecated `[section.subsection]`, `key = value` on the header line, implicit
 * boolean keys, `#`/`;` comments, quoting, `\n` `\t` `\b` `\\` `\"` escapes and
 * backslash-newline continuations, CRLF line endings and a UTF-8 BOM.
 */

export interface GitConfigEntry {
  /** Lower-cased section name. */
  section: string;
  /** Case-sensitive subsection (lower-cased for the deprecated dotted form). */
  subsection?: string;
  /** Lower-cased variable name. */
  name: string;
  /** `null` for an implicit boolean (`[core] bare`). */
  value: string | null;
  /** 1-based line where the variable starts. */
  line: number;
}

export interface GitConfigParseResult {
  entries: GitConfigEntry[];
  /** Git refuses the whole file on a syntax error; entries before it are still reported. */
  error?: { line: number; message: string };
}

export function gitConfigKey(entry: Pick<GitConfigEntry, "section" | "subsection" | "name">): string {
  return entry.subsection === undefined
    ? `${entry.section}.${entry.name}`
    : `${entry.section}.${entry.subsection}.${entry.name}`;
}

export function parseGitConfig(text: string): GitConfigParseResult {
  const parser = new Parser(text.startsWith("\uFEFF") ? text.slice(1) : text);
  const entries: GitConfigEntry[] = [];
  try {
    parser.parse(entries);
    return { entries };
  } catch (error) {
    if (!(error instanceof GitConfigSyntaxError)) throw error;
    return { entries, error: { line: error.line, message: error.message } };
  }
}

class GitConfigSyntaxError extends Error {
  constructor(readonly line: number, message: string) {
    super(message);
  }
}

class Parser {
  private index = 0;
  private line = 1;
  private section: { name: string; subsection?: string } | undefined;

  constructor(private readonly text: string) {}

  parse(entries: GitConfigEntry[]): void {
    while (true) {
      const character = this.next();
      if (character === undefined) return;
      if (character === "\n") continue;
      if (isSpace(character)) continue;
      if (character === "#" || character === ";") {
        this.skipComment();
        continue;
      }
      if (character === "[") {
        this.section = this.parseSectionHeader();
        continue;
      }
      if (!isAlpha(character)) throw this.error("invalid key");
      if (!this.section) throw this.error("key outside a section");
      const line = this.line;
      const name = this.parseName(character);
      const value = this.parseValueAfterName();
      entries.push({
        section: this.section.name,
        ...(this.section.subsection === undefined ? {} : { subsection: this.section.subsection }),
        name,
        value,
        line,
      });
    }
  }

  /** Git normalizes `\r\n` to `\n` while reading. */
  private next(): string | undefined {
    if (this.index >= this.text.length) return undefined;
    let character = this.text[this.index++]!;
    if (character === "\r" && this.text[this.index] === "\n") {
      this.index += 1;
      character = "\n";
    }
    if (character === "\n") this.line += 1;
    return character;
  }

  private peek(): string | undefined {
    const character = this.text[this.index];
    if (character === "\r" && this.text[this.index + 1] === "\n") return "\n";
    return character;
  }

  private skipComment(): void {
    while (true) {
      const character = this.next();
      if (character === undefined || character === "\n") return;
    }
  }

  private parseSectionHeader(): { name: string; subsection?: string } {
    const line = this.line;
    let name = "";
    while (true) {
      const character = this.next();
      if (character === undefined || character === "\n") throw this.error("unterminated section header", line);
      if (character === "]") {
        if (!name) throw this.error("empty section name");
        const dot = name.indexOf(".");
        if (dot >= 0) {
          // Deprecated `[section.subsection]` form: Git lower-cases the whole name.
          const section = name.slice(0, dot);
          if (!section) throw this.error("empty section name");
          return { name: section.toLowerCase(), subsection: name.slice(dot + 1).toLowerCase() };
        }
        return { name: name.toLowerCase() };
      }
      if (isSpace(character)) return { name: this.requireSectionName(name), subsection: this.parseSubsection() };
      if (!isAlnum(character) && character !== "-" && character !== ".") throw this.error("invalid section name");
      name += character;
    }
  }

  private requireSectionName(name: string): string {
    if (!name || name.includes(".")) throw this.error("invalid section name");
    return name.toLowerCase();
  }

  private parseSubsection(): string {
    let character = this.next();
    while (character !== undefined && isSpace(character)) character = this.next();
    if (character !== "\"") throw this.error("expected a quoted subsection");
    let subsection = "";
    while (true) {
      character = this.next();
      if (character === undefined || character === "\n") throw this.error("unterminated subsection");
      if (character === "\"") break;
      if (character === "\\") {
        const escaped = this.next();
        if (escaped === undefined || escaped === "\n") throw this.error("unterminated subsection");
        subsection += escaped;
        continue;
      }
      subsection += character;
    }
    if (this.next() !== "]") throw this.error("expected ] after subsection");
    return subsection;
  }

  private parseName(first: string): string {
    let name = first;
    while (true) {
      const character = this.peek();
      if (character === undefined || !(isAlnum(character) || character === "-")) break;
      name += character;
      this.index += 1;
    }
    return name.toLowerCase();
  }

  private parseValueAfterName(): string | null {
    while (true) {
      const character = this.peek();
      if (character === undefined) return null;
      if (character === "\n") {
        this.next();
        return null;
      }
      if (isSpace(character)) {
        this.next();
        continue;
      }
      if (character === "#" || character === ";") {
        this.next();
        this.skipComment();
        return null;
      }
      if (character === "=") {
        this.next();
        return this.parseValue();
      }
      throw this.error("invalid key");
    }
  }

  /** Mirrors git/config.c parse_value(). */
  private parseValue(): string {
    const line = this.line;
    let value = "";
    let quote = false;
    let comment = false;
    let pendingSpaces = 0;
    while (true) {
      const character = this.next();
      if (character === undefined || character === "\n") {
        if (quote) throw this.error("unterminated quoted value", line);
        return value;
      }
      if (comment) continue;
      if (!quote) {
        if (character === ";" || character === "#") {
          comment = true;
          continue;
        }
        if (isSpace(character)) {
          if (value.length > 0) pendingSpaces += 1;
          continue;
        }
      }
      if (pendingSpaces > 0) {
        value += " ".repeat(pendingSpaces);
        pendingSpaces = 0;
      }
      if (character === "\\") {
        const escaped = this.next();
        if (escaped === "\n") continue;
        if (escaped === "t") value += "\t";
        else if (escaped === "b") value += "\b";
        else if (escaped === "n") value += "\n";
        else if (escaped === "\\" || escaped === "\"") value += escaped;
        else throw this.error("invalid escape in value");
        continue;
      }
      if (character === "\"") {
        quote = !quote;
        continue;
      }
      value += character;
    }
  }

  private error(message: string, line = this.line): GitConfigSyntaxError {
    return new GitConfigSyntaxError(line, `bad config line ${line}: ${message}`);
  }
}

function isSpace(character: string): boolean {
  return character === " " || character === "\t" || character === "\v" || character === "\f";
}

function isAlpha(character: string): boolean {
  return /^[A-Za-z]$/.test(character);
}

function isAlnum(character: string): boolean {
  return /^[A-Za-z0-9]$/.test(character);
}

/** Git boolean parsing for `core.bare`, `extensions.worktreeConfig` and friends. */
export function parseGitBoolean(value: string | null): boolean | undefined {
  if (value === null) return true;
  const normalized = value.trim().toLowerCase();
  if (["true", "yes", "on", "1"].includes(normalized)) return true;
  if (["false", "no", "off", "0", ""].includes(normalized)) return false;
  if (/^-?\d+$/.test(normalized)) return Number(normalized) !== 0;
  return undefined;
}
