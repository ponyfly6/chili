import { expect, test } from "bun:test";
import type { DiffFile } from "./diff-model.js";
import { ancestorDirectories, changedDirectories, changeMarks, closeTab, fileLanguage, lineCount, openTab, visibleRows, type DirectoryState } from "./project-files-model.js";

const ready = (entries: Array<[string, "directory" | "file"]>): DirectoryState => ({ status: "ready", truncated: false, entries: entries.map(([name, kind]) => ({ name, kind })) });
const tree = new Map<string, DirectoryState>([
  ["", ready([["packages", "directory"], ["docs", "directory"], ["README.md", "file"]])],
  ["packages", ready([["core", "directory"]])],
  ["packages/core", ready([["runtime-service.ts", "file"], ["index.ts", "file"]])],
  ["docs", { status: "loading" }],
]);

test("rows follow the expanded folders depth first and say which are still loading", () => {
  const rows = visibleRows(tree, new Set(["packages", "packages/core", "docs"]));
  expect(rows.map((row) => `${"  ".repeat(row.depth)}${row.name}${row.state ? ` (${row.state})` : ""}`)).toEqual([
    "packages", "  core", "    runtime-service.ts", "    index.ts", "docs (loading)", "README.md",
  ]);
  expect(visibleRows(tree, new Set()).map((row) => row.path)).toEqual(["packages", "docs", "README.md"]);
});

test("a filter keeps matches and the folders above them, opening those folders", () => {
  const rows = visibleRows(tree, new Set(), "runtime");
  expect(rows.map((row) => [row.path, row.expanded])).toEqual([["packages", true], ["packages/core", true], ["packages/core/runtime-service.ts", false]]);
  expect(visibleRows(tree, new Set(), "nothing")).toEqual([]);
});

test("uncommitted changes mark files and every folder above them", () => {
  const file = (path: string, kind: DiffFile["kind"]) => ({ id: path, path, kind, added: 1, removed: 0, lines: [], raw: "" }) satisfies DiffFile;
  const marks = changeMarks([file("packages/core/a.ts", "modified"), file("docs/new.md", "added"), file("old.ts", "deleted"), file("x", "metadata")]);
  expect([...marks]).toEqual([["packages/core/a.ts", "M"], ["docs/new.md", "A"], ["old.ts", "D"]]);
  expect([...changedDirectories(marks)].sort()).toEqual(["docs", "packages", "packages/core"]);
  expect(ancestorDirectories("a/b/c.ts")).toEqual(["a", "a/b"]);
  expect(ancestorDirectories("c.ts")).toEqual([]);
});

test("tabs open next to the active one, stay bounded, and closing picks a neighbour", () => {
  expect(openTab(["a", "b", "c"], "a", "d")).toEqual(["a", "d", "b", "c"]);
  expect(openTab(["a", "b"], "b", "a")).toEqual(["a", "b"]);
  expect(openTab(["a", "b", "c"], "c", "d", 3)).toEqual(["b", "c", "d"]);
  expect(closeTab(["a", "b", "c"], "b", "b")).toEqual({ tabs: ["a", "c"], active: "c" });
  expect(closeTab(["a", "b", "c"], "c", "c")).toEqual({ tabs: ["a", "b"], active: "b" });
  expect(closeTab(["a", "b"], "a", "b")).toEqual({ tabs: ["a"], active: "a" });
  expect(closeTab(["a"], "a", "a")).toEqual({ tabs: [], active: undefined });
});

test("languages come from the file name and line counts ignore a final newline", () => {
  expect(fileLanguage("src/app.tsx")).toBe("tsx");
  expect(fileLanguage("Dockerfile")).toBe("dockerfile");
  expect(fileLanguage("LICENSE")).toBeUndefined();
  expect(lineCount("")).toBe(0);
  expect(lineCount("a\nb\n")).toBe(2);
  expect(lineCount("a\nb")).toBe(2);
});
