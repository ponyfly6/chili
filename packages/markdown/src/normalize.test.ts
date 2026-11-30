import { expect, test } from "bun:test";
import { normalizeMarkdown } from "./normalize.js";

test("adds the blank lines details bodies need", () => {
  expect(normalizeMarkdown("<details>\n<summary>答案</summary>\n**B**\n</details>"))
    .toBe("<details>\n<summary>答案</summary>\n\n**B**\n\n</details>");
});

test("leaves fenced code untouched", () => {
  const text = "```html\n<summary>x</summary>\nbody\n</details>\n\\(a\\)\n```";
  expect(normalizeMarkdown(text)).toBe(text);
});

test("converts LaTeX delimiters to remark-math syntax outside inline code", () => {
  expect(normalizeMarkdown("设 \\(x\\) 与 `\\(y\\)`")).toBe("设 $$x$$ 与 `\\(y\\)`");
  expect(normalizeMarkdown("\\[\na+b\n\\]")).toBe("$$\na+b\n$$");
  expect(normalizeMarkdown("\\[a+b\\]")).toBe("$$\na+b\n$$");
  expect(normalizeMarkdown("  $$E=mc^2$$")).toBe("  $$\n  E=mc^2\n  $$");
});

test("does not mistake shell variables or prices for math", () => {
  expect(normalizeMarkdown("echo $HOME costs $5")).toBe("echo $HOME costs $5");
});
