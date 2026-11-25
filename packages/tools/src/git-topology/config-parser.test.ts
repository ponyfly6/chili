import { expect, test } from "bun:test";
import { gitConfigKey, parseGitBoolean, parseGitConfig } from "./config-parser.js";
import { wildmatch } from "./wildmatch.js";

function pairs(text: string): Array<[string, string | null]> {
  const parsed = parseGitConfig(text);
  expect(parsed.error).toBeUndefined();
  return parsed.entries.map((entry) => [gitConfigKey(entry), entry.value]);
}

test("git config parser follows Git's section, quoting, escape and continuation rules", () => {
  expect(pairs([
    "\uFEFF# leading comment",
    "[Core]",
    "\tHooksPath = .githooks   ; trailing comment",
    "\tbare",
    "\tbare = false",
    "[remote \"Origin \\\"x\\\"\"]",
    "\turl = \"ssh://host/a b\"  # c",
    "[branch.Feature] remote = origin",
    "[alias]",
    "\tlong = \"!echo one \\",
    "two\"",
    "\tesc = a\\tb\\\\c\\\"d\\ne",
    "\tspaced =   x   y  ",
    "\tempty =",
    "",
  ].join("\r\n"))).toEqual([
    ["core.hookspath", ".githooks"],
    ["core.bare", null],
    ["core.bare", "false"],
    ["remote.Origin \"x\".url", "ssh://host/a b"],
    ["branch.feature.remote", "origin"],
    ["alias.long", "!echo one two"],
    ["alias.esc", "a\tb\\c\"d\ne"],
    ["alias.spaced", "x   y"],
    ["alias.empty", ""],
  ]);
});

test("git config parser reports the first syntax error with entries before it", () => {
  const parsed = parseGitConfig("[core]\n\thooksPath = ok\n[broken\n\tafter = no\n");
  expect(parsed.entries.map(gitConfigKey)).toEqual(["core.hookspath"]);
  expect(parsed.error?.line).toBe(3);
  expect(parseGitConfig("[core]\n\tkey = \"unterminated\n").error).toBeDefined();
  expect(parseGitConfig("key = outside\n").error).toBeDefined();
  expect(parseGitConfig("[core]\n\tkey = bad\\q\n").error).toBeDefined();
});

test("git booleans and wildmatch follow Git semantics", () => {
  expect(parseGitBoolean(null)).toBe(true);
  expect(parseGitBoolean("Yes")).toBe(true);
  expect(parseGitBoolean("off")).toBe(false);
  expect(parseGitBoolean("2")).toBe(true);
  expect(parseGitBoolean("maybe")).toBeUndefined();

  expect(wildmatch("**/work/**", "/home/u/work/repo/.git")).toBe(true);
  expect(wildmatch("/home/u/work/**", "/home/u/work/repo/.git")).toBe(true);
  expect(wildmatch("/home/u/*/.git", "/home/u/repo/.git")).toBe(true);
  expect(wildmatch("/home/u/*/.git", "/home/u/a/b/.git")).toBe(false);
  expect(wildmatch("/home/u/**/.git", "/home/u/.git")).toBe(true);
  expect(wildmatch("/HOME/U/**", "/home/u/x", { caseInsensitive: true })).toBe(true);
  expect(wildmatch("/HOME/U/**", "/home/u/x")).toBe(false);
  expect(wildmatch("feature/**", "feature/a/b")).toBe(true);
  expect(wildmatch("feat?re", "feature")).toBe(true);
  expect(wildmatch("[!a-c]x", "dx")).toBe(true);
  expect(wildmatch("[!a-c]x", "bx")).toBe(false);
  expect(wildmatch("[[:digit:]]*", "7up")).toBe(true);
  expect(wildmatch("a[/]b", "a/b")).toBe(false);
  expect(wildmatch("a\\*b", "a*b")).toBe(true);
  expect(wildmatch("a\\*b", "axb")).toBe(false);
});
