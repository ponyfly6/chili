import { posix } from "node:path";

/**
 * Hard denials (design §2.1): a recursive deletion whose argv and target can be
 * determined to be the filesystem root or the whole home directory. This is
 * deliberately not a general command-prefix rule.
 */
export interface HardDenyContext {
  /** Host-determined home directory; a caller-supplied HOME is never trusted. */
  homeDirectory: string;
  username?: string;
  /** Additional host-verified aliases of the home directory (for example its realpath). */
  homeAliases?: readonly string[];
  /** Canonical command cwd; relative operands such as `.` or `*` resolve against it. */
  cwd?: string;
}

export interface HardDenyMatch {
  argv: readonly string[];
  target: "root" | "home";
  operand: string;
  reason: string;
}

const MAX_DEPTH = 4;
const WRAPPER_OPTIONS_WITH_ARGUMENT: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "-R"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "-C", "-P", "-S", "--unset", "--chdir"]),
  exec: new Set(["-a"]),
  nice: new Set(["-n"]),
  time: new Set(["-f", "-o"]),
  command: new Set(),
  builtin: new Set(),
  nohup: new Set(),
};

export function detectHardDeny(command: string, context: HardDenyContext): HardDenyMatch | undefined {
  return scanCommand(command, context, 0);
}

function scanCommand(command: string, context: HardDenyContext, depth: number): HardDenyMatch | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const { commands, substitutions } = splitCommands(command);
  for (const nested of substitutions) {
    const match = scanCommand(nested, context, depth + 1);
    if (match) return match;
  }
  // Protected targets named anywhere on the line feed `… | xargs rm -r` (a fallback, not exhaustive).
  const lineTargets = commands.some((words) => words.some((word) => /^(?:\S*\/)?xargs$/.test(word.text)))
    ? commands.flatMap((words) => words.map((word) => ({ ...word, text: expandHomeMarkers(word.text, context) })))
      .flatMap((word) => classifyOperand(word, context) ? [word.text] : [])
    : [];
  // `cd ~ && rm -rf .` deletes the home too: track the effective directory across simple commands.
  let current: HardDenyContext = context;
  for (const words of commands) {
    const match = scanSimpleCommand(words, current, depth, lineTargets);
    if (match) return match;
    current = afterCd(words, current);
  }
  return undefined;
}

function afterCd(input: readonly Word[], context: HardDenyContext): HardDenyContext {
  const words = input.map((word) => ({ ...word, text: expandHomeMarkers(word.text, context) }));
  const program = words[0]?.text;
  if (program !== "cd" && program !== "pushd") return context;
  const operands = words.slice(1).filter((word) => !word.text.startsWith("-") || word.text === "-");
  const target = operands[0]?.text;
  if (target === undefined) return { ...context, cwd: context.homeDirectory };
  if (target === "-" || target.includes("\u0000")) {
    const { cwd: _unknown, ...rest } = context;
    return rest;
  }
  if (target.startsWith("/")) return { ...context, cwd: posix.normalize(target) };
  return context.cwd ? { ...context, cwd: posix.join(context.cwd, target) } : context;
}

function scanSimpleCommand(input: readonly Word[], context: HardDenyContext, depth: number, lineTargets: readonly string[] = []): HardDenyMatch | undefined {
  let words = input.map((word) => ({ ...word, text: expandHomeMarkers(word.text, context) }));
  // Leading assignments (`FOO=bar rm …`) and transparent wrappers.
  while (words.length > 0) {
    const first = words[0]!;
    if (first.assignment) { words.shift(); continue; }
    const name = posix.basename(first.text);
    if (name === "sudo" || name === "doas" || name === "env" || name === "command" || name === "builtin"
      || name === "exec" || name === "nohup" || name === "time" || name === "nice") {
      words.shift();
      if (name === "command" && words.some((word) => word.text === "-v" || word.text === "-V")) return undefined;
      words = skipWrapperOptions(name, words);
      continue;
    }
    break;
  }
  const argv = words.map((word) => word.text);
  const program = argv[0] === undefined ? undefined : posix.basename(argv[0]);
  if (!program) return undefined;
  if ((program === "bash" || program === "sh" || program === "zsh" || program === "dash") && argv.length >= 3) {
    const index = argv.findIndex((value, position) => position > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(value));
    if (index > 0 && argv[index + 1] !== undefined) return scanCommand(argv[index + 1]!, context, depth + 1);
    return undefined;
  }
  if (program === "eval") return scanCommand(argv.slice(1).join(" "), context, depth + 1);
  if (program === "find") return scanFind(words, context);
  if (program === "xargs") {
    const payload = skipXargsOptions(words.slice(1));
    const name = payload[0] ? posix.basename(payload[0].text) : undefined;
    if ((name === "rm" || name === "sudo" || name === "env" || name === "command") && lineTargets.length
      && payload.some((word, index) => index > 0 && /^-[a-zA-Z]*[rR]|^--recursive$/.test(word.text))) {
      const operand = lineTargets[0]!;
      const target = operand === "/" || posix.normalize(operand) === "/" ? "root" : "home";
      return { argv, target, operand, reason: `Refusing to run a recursive deletion fed by xargs from ${operand}.` };
    }
    return payload.length ? scanSimpleCommand(payload, context, depth, lineTargets) : undefined;
  }
  if (program !== "rm") return undefined;

  let recursive = false;
  const operands: Word[] = [];
  let optionsEnded = false;
  for (const word of words.slice(1)) {
    const value = word.text;
    if (!optionsEnded && value === "--") { optionsEnded = true; continue; }
    if (!optionsEnded && value.startsWith("--")) {
      if (value === "--recursive") recursive = true;
      continue;
    }
    if (!optionsEnded && value.startsWith("-") && value.length > 1) {
      if (/[rR]/.test(value.slice(1))) recursive = true;
      continue;
    }
    operands.push(word);
  }
  if (!recursive) return undefined;
  for (const operand of operands) {
    const target = classifyOperand(operand, context);
    if (target) {
      return {
        argv,
        target,
        operand: operand.text,
        reason: target === "root"
          ? `Refusing to run a recursive deletion of the filesystem root (${operand.text}).`
          : `Refusing to run a recursive deletion of the entire home directory (${operand.text}).`,
      };
    }
  }
  return undefined;
}

/** `find <start…> … -delete` or `-exec rm …` on the root or the whole home. */
function scanFind(words: readonly Word[], context: HardDenyContext): HardDenyMatch | undefined {
  const rest = words.slice(1);
  const firstExpression = rest.findIndex((word) => /^[-(!,]/.test(word.text));
  const starts = firstExpression < 0 ? rest : rest.slice(0, firstExpression);
  const expression = firstExpression < 0 ? [] : rest.slice(firstExpression).map((word) => word.text);
  const deletes = expression.includes("-delete") || expression.some((value, index) =>
    /^-(?:exec|execdir|ok|okdir)$/.test(value) && posix.basename(expression[index + 1] ?? "") === "rm");
  if (!deletes) return undefined;
  for (const start of starts.length ? starts : [{ text: ".", globbable: false, assignment: false }]) {
    const target = classifyOperand(start, context);
    if (target) {
      return { argv: words.map((word) => word.text), target, operand: start.text,
        reason: target === "root" ? `Refusing to run a find deletion over the filesystem root (${start.text}).`
          : `Refusing to run a find deletion over the entire home directory (${start.text}).` };
    }
  }
  return undefined;
}

const XARGS_OPTIONS_WITH_ARGUMENT = new Set(["-n", "-I", "-i", "-L", "-l", "-P", "-d", "-E", "-e", "-s", "-a", "-R", "-S", "-J"]);

function skipXargsOptions(words: readonly Word[]): Word[] {
  let index = 0;
  while (index < words.length) {
    const value = words[index]!.text;
    if (value === "--") { index++; break; }
    if (!value.startsWith("-") || value === "-") break;
    index += XARGS_OPTIONS_WITH_ARGUMENT.has(value) ? 2 : 1;
  }
  return words.slice(index);
}

function skipWrapperOptions(name: string, words: Word[]): Word[] {
  const withArgument = WRAPPER_OPTIONS_WITH_ARGUMENT[name] ?? new Set<string>();
  let index = 0;
  while (index < words.length) {
    const value = words[index]!.text;
    if (value === "--") { index++; break; }
    if (name === "env" && words[index]!.assignment) { index++; continue; }
    if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) { index++; continue; }
    if (name === "nice" && /^-\d+$/.test(value)) { index++; continue; }
    if (!value.startsWith("-") || value === "-") break;
    index += withArgument.has(value) ? 2 : 1;
  }
  return words.slice(index);
}

function classifyOperand(word: Word, context: HardDenyContext): "root" | "home" | undefined {
  let value = word.text;
  // `rm -rf /*` and `rm -rf ~/*` delete every child of the protected directory.
  if (word.globbable && /\/\*+$/.test(value)) value = value.replace(/\/\*+$/, "/");
  if (word.globbable && /^\*+$/.test(value)) value = ".";
  if (!value.startsWith("/")) {
    if (!context.cwd?.startsWith("/") || value.includes("\u0000") || value.startsWith("~")) return undefined;
    value = posix.join(context.cwd, value);
  }
  const normalized = posix.normalize(value);
  const path = normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  if (path === "/") return "root";
  const homes = new Set([context.homeDirectory, ...(context.homeAliases ?? [])]
    .filter((home) => home.startsWith("/"))
    .map((home) => { const p = posix.normalize(home); return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p; }));
  if (context.username) {
    homes.add(`/Users/${context.username}`);
    homes.add(`/home/${context.username}`);
  }
  return homes.has(path) ? "home" : undefined;
}

interface Word {
  text: string;
  /** Contains unquoted glob characters. */
  globbable: boolean;
  /** `NAME=value` with an unquoted name prefix. */
  assignment: boolean;
}

/**
 * A conservative POSIX-shell word splitter. It expands only the host-owned home
 * aliases (`~`, `~user`, `$HOME`, `${HOME}`) and records command substitutions so
 * they are scanned as commands too.
 */
function splitCommands(command: string): { commands: Word[][]; substitutions: string[] } {
  const commands: Word[][] = [];
  const substitutions: string[] = [];
  let words: Word[] = [];
  let text = "";
  let started = false;
  let globbable = false;
  let quoted = false;
  let wordStart = true;
  const flush = (): void => {
    if (started) {
      words.push({ text, globbable, assignment: !quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text) });
    }
    text = ""; started = false; globbable = false; quoted = false; wordStart = true;
  };
  const endCommand = (): void => {
    flush();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (char === "\\") {
      const next = command[index + 1];
      if (next === "\n") { index++; continue; }
      if (next !== undefined) { text += next; started = true; quoted = true; wordStart = false; index++; }
      continue;
    }
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      const value = end < 0 ? command.slice(index + 1) : command.slice(index + 1, end);
      text += value; started = true; quoted = true; wordStart = false;
      index = end < 0 ? command.length : end;
      continue;
    }
    if (char === "\"") {
      let cursor = index + 1;
      while (cursor < command.length && command[cursor] !== "\"") {
        const inner = command[cursor]!;
        if (inner === "\\" && cursor + 1 < command.length) { text += command[cursor + 1]; cursor += 2; continue; }
        if (inner === "$") {
          const expansion = readDollar(command, cursor);
          if (expansion) {
            if (expansion.substitution !== undefined) substitutions.push(expansion.substitution);
            text += expansion.value;
            cursor = expansion.end;
            continue;
          }
        }
        if (inner === "`") {
          const end = command.indexOf("`", cursor + 1);
          substitutions.push(end < 0 ? command.slice(cursor + 1) : command.slice(cursor + 1, end));
          text += "\u0000";
          cursor = end < 0 ? command.length : end + 1;
          continue;
        }
        text += inner;
        cursor++;
      }
      started = true; quoted = true; wordStart = false;
      index = cursor;
      continue;
    }
    if (char === "$") {
      const expansion = readDollar(command, index);
      if (expansion) {
        if (expansion.substitution !== undefined) substitutions.push(expansion.substitution);
        text += expansion.value; started = true; wordStart = false;
        index = expansion.end - 1;
        continue;
      }
    }
    if (char === "`") {
      const end = command.indexOf("`", index + 1);
      substitutions.push(end < 0 ? command.slice(index + 1) : command.slice(index + 1, end));
      text += "\u0000"; started = true; wordStart = false;
      index = end < 0 ? command.length : end;
      continue;
    }
    if (char === "~" && wordStart) {
      const rest = /^~([A-Za-z0-9._-]*)(?=$|[/\s;&|()<>])/.exec(command.slice(index));
      if (rest) {
        text += rest[1] ? `\u0001~${rest[1]}` : "\u0001HOME";
        started = true; wordStart = false;
        index += rest[0].length - 1;
        continue;
      }
    }
    if (char === "#" && !started) {
      const end = command.indexOf("\n", index);
      index = end < 0 ? command.length : end - 1;
      continue;
    }
    if (char === ";" || char === "&" || char === "|" || char === "\n" || char === "(" || char === ")"
      || ((char === "{" || char === "}") && !started)) {
      endCommand();
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") { flush(); continue; }
    if (char === "<" || char === ">") {
      flush();
      // Skip the redirection target so `rm -rf x > /` is not read as an operand.
      let cursor = index + 1;
      while (command[cursor] === ">" || command[cursor] === "&" || command[cursor] === "|") cursor++;
      while (command[cursor] === " " || command[cursor] === "\t") cursor++;
      while (cursor < command.length && !/[\s;&|()<>]/.test(command[cursor]!)) cursor++;
      index = cursor - 1;
      continue;
    }
    if (char === "*" || char === "?" || char === "[") globbable = true;
    text += char; started = true; wordStart = false;
  }
  endCommand();
  return { commands, substitutions };
}

const HOME_MARKER = "\u0001HOME";

function readDollar(command: string, index: number): { value: string; end: number; substitution?: string } | undefined {
  const rest = command.slice(index);
  if (rest.startsWith("$(") && !rest.startsWith("$((")) {
    let depth = 0;
    for (let cursor = index + 1; cursor < command.length; cursor++) {
      if (command[cursor] === "(") depth++;
      else if (command[cursor] === ")" && --depth === 0) {
        return { value: "\u0000", end: cursor + 1, substitution: command.slice(index + 2, cursor) };
      }
    }
    return { value: "\u0000", end: command.length, substitution: command.slice(index + 2) };
  }
  const named = /^\$(?:\{HOME\}|HOME(?![A-Za-z0-9_]))/.exec(rest);
  if (named) return { value: HOME_MARKER, end: index + named[0].length };
  return undefined;
}

function expandHomeMarkers(text: string, context: HardDenyContext): string {
  let value = text.replaceAll(HOME_MARKER, context.homeDirectory);
  value = value.replace(/\u0001~([A-Za-z0-9._-]+)/g, (_match, user: string) =>
    user === context.username ? context.homeDirectory : `~${user}`);
  return value;
}
