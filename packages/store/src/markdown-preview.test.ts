import { expect, test } from "bun:test";
import { markdownPreview } from "./markdown-preview.js";

test("outline text keeps labels, strips block and inline markers, and hides fenced code", () => {
  const text = "# **Heading**\n> - See [the docs](https://example.test) and `file.ts`.\n\n````ts\n```\nsecret\n````\n1. Done";
  expect(markdownPreview(text, 160)).toBe("Heading See the docs and file.ts. [代码] Done");
  expect(markdownPreview("- *one* and _two_ in file_name", 160)).toBe("one and two in file_name");
  expect(markdownPreview("~~~\nstill streaming", 160)).toBe("[代码]");
});

test("preview limits include the ellipsis and preserve Unicode boundaries", () => {
  expect(markdownPreview("甲🙂乙", 4)).toBe("甲🙂乙");
  expect(markdownPreview("甲🙂乙", 3)).toBe("甲…");
  expect(markdownPreview("abcd", 4, true)).toBe("abc…");
});
