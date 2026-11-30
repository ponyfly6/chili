import { expect, test } from "bun:test";
import { fileReferenceFromHref, parseFileReference } from "./file-refs.js";
import { markdownPreviewText } from "./preview.js";

test("parses path references with optional locations", () => {
  expect(parseFileReference("packages/core/src/plugin-host.ts:42")).toEqual({ path: "packages/core/src/plugin-host.ts", line: 42 });
  expect(parseFileReference("./docs/a.md#L3-L9")).toEqual({ path: "./docs/a.md", line: 3 });
  expect(parseFileReference("/Users/me/x/y.tsx:7:2")).toEqual({ path: "/Users/me/x/y.tsx", line: 7, column: 2 });
  expect(parseFileReference(".github/workflows/ci.yml")).toEqual({ path: ".github/workflows/ci.yml" });
});

test("rejects URLs, domains and bare names", () => {
  expect(parseFileReference("https://x.dev/a.ts")).toBeUndefined();
  expect(parseFileReference("github.com/a/b.ts")).toBeUndefined();
  expect(parseFileReference("App.tsx")).toBeUndefined();
  expect(parseFileReference("src/Makefile")).toBeUndefined();
});

test("reads local file targets from links", () => {
  expect(fileReferenceFromHref("src/a.ts#L12")).toEqual({ path: "src/a.ts", line: 12 });
  expect(fileReferenceFromHref("file:///Users/me/a%20b.ts")).toEqual({ path: "/Users/me/a b.ts" });
  expect(fileReferenceFromHref("https://example.com/a.ts")).toBeUndefined();
  expect(fileReferenceFromHref("#user-content-fn-1")).toBeUndefined();
  expect(fileReferenceFromHref("javascript:alert(1)")).toBeUndefined();
});

test("previews Markdown as one bounded line", () => {
  expect(markdownPreviewText("## 结论\n\n**是同一套** harness。\n\n```ts\nx\n```\n- 第二点", 80)).toBe("结论 是同一套 harness。 [代码] 第二点");
  expect(markdownPreviewText("一二三四五六", 4)).toBe("一二三…");
});
