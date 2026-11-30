import { describe, expect, test } from "bun:test";
import { codeFenceClosed, splitBlocks } from "./blocks.js";
import { normalizeMarkdown } from "./normalize.js";

describe("splitBlocks", () => {
  test("splits independent paragraphs, lists and code", () => {
    const blocks = splitBlocks("第一段\n\n- a\n- b\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n最后");
    expect(blocks.map((block) => block.trim())).toEqual(["第一段", "- a\n- b", "```ts\nconst a = 1;\n\nconst b = 2;\n```", "最后"]);
  });

  test("keeps a details element and its Markdown body together", () => {
    const text = normalizeMarkdown("题目\n\n<details><summary>参考答案</summary>\n\n**B**\n\n解析段落\n\n</details>\n\n下一题");
    const blocks = splitBlocks(text);
    expect(blocks).toHaveLength(3);
    expect(blocks[1]).toContain("<details>");
    expect(blocks[1]).toContain("解析段落");
    expect(blocks[1]).toContain("</details>");
  });

  test("keeps display math with blank lines together", () => {
    const blocks = splitBlocks("前\n\n$$\na\n\nb\n$$\n\n后");
    expect(blocks.map((block) => block.trim())).toEqual(["前", "$$\na\n\nb\n$$", "后"]);
  });

  test("keeps documents with footnotes or reference links whole", () => {
    expect(splitBlocks("正文[^1]\n\n下一段\n\n[^1]: 注释")).toHaveLength(1);
    expect(splitBlocks("见 [文档][d]\n\n下一段\n\n[d]: https://example.com")).toHaveLength(1);
  });

  test("concatenates back to the input", () => {
    const text = "# 标题\n\n段落\n\n> 引用\n\n| a | b |\n| - | - |\n| 1 | 2 |\n";
    expect(splitBlocks(text).join("")).toBe(text);
  });
});

test("codeFenceClosed detects a fence that is still streaming", () => {
  expect(codeFenceClosed("```mermaid\ngraph LR\n```\n")).toBe(true);
  expect(codeFenceClosed("```mermaid\ngraph LR\n  A --> B")).toBe(false);
  expect(codeFenceClosed("plain paragraph")).toBe(true);
});
