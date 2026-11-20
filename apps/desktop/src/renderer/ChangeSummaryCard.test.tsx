import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChangeSummaryCard } from "./ChangeSummaryCard.js";
import { parseDiff, summarizeDiff } from "./diff-model.js";

const patch = (path: string, added: number) => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
  `@@ -1,1 +1,${added + 1} @@`, "-old", ...Array.from({ length: added + 1 }, (_, index) => `+line ${index}`)].join("\n");

test("the change card totals the turn and lists its first files", () => {
  const summary = summarizeDiff(parseDiff([patch("src/pages/Login.tsx", 17), patch("src/lib/validation.ts", 3)].join("\n")));
  expect(summary).toEqual({ added: 22, removed: 2, files: [
    { path: "src/pages/Login.tsx", added: 18, removed: 1 },
    { path: "src/lib/validation.ts", added: 4, removed: 1 },
  ] });
  const html = renderToStaticMarkup(<ChangeSummaryCard summary={summary} onOpen={() => {}} />);
  expect(html).toContain("改动了 2 个文件");
  expect(html).toContain("+22");
  expect(html).toContain("src/lib/validation.ts");
  expect(html).not.toContain("还有");
});

test("long change lists stay compact", () => {
  const summary = summarizeDiff(parseDiff(Array.from({ length: 7 }, (_, index) => patch(`file-${index}.ts`, 1)).join("\n")));
  const html = renderToStaticMarkup(<ChangeSummaryCard summary={summary} onOpen={() => {}} />);
  expect(html).toContain("还有 2 个文件");
  expect(html).not.toContain("file-6.ts");
});
