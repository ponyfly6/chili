import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

const here = import.meta.dir;

/** Static `md-*` class names the renderer emits (JSX className strings and hast className arrays). */
function emittedClasses(): Set<string> {
  const classes = new Set<string>();
  for (const file of readdirSync(here)) {
    if (!/\.(ts|tsx)$/.test(file) || file.includes(".test.")) continue;
    const source = readFileSync(join(here, file), "utf8");
    const literals = [
      ...source.matchAll(/className="([^"]+)"/g),
      ...source.matchAll(/className=\{`([^`]+)`\}/g),
      ...source.matchAll(/className: \[([^\]]+)\]/g),
    ].map((match) => match[1]!);
    for (const literal of literals) {
      for (const token of literal.replace(/\$\{[^}]*\}/g, " ").split(/[\s"',]+/)) {
        if (/^md-[a-z-]+[a-z]$/.test(token)) classes.add(token);
      }
    }
  }
  return classes;
}

/** Semantic hooks that deliberately render as plain inline text. */
const UNSTYLED = new Set(["md-file-ref", "md-link-text", "md-math", "md-math-inline"]);

test("every class the renderer emits has a rule in markdown.css", () => {
  const css = readFileSync(join(here, "markdown.css"), "utf8");
  const classes = emittedClasses();
  // Guards against the extractor silently matching nothing.
  expect(classes.size).toBeGreaterThan(20);
  const missing = [...classes].filter((name) => !UNSTYLED.has(name) && !new RegExp(`\\.${name}(?![\\w-])`).test(css)).sort();
  expect(missing).toEqual([]);
});

test("the diagram viewer covers the window instead of joining the page flow", () => {
  const css = readFileSync(join(here, "markdown.css"), "utf8");
  const backdrop = /\.md-viewer-backdrop\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  expect(backdrop).toContain("position: fixed");
  expect(backdrop).toContain("inset: 0");
});
