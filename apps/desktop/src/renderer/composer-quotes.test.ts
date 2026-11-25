import { expect, test } from "bun:test";
import { MAX_QUOTE_CHARS, normalizeQuoteText, promptWithQuotes, quoteSourceLabel } from "./composer-quotes.js";

test("quoted text keeps the selected words and lines but not browser spacing artifacts", () => {
  expect(normalizeQuoteText("  first line\r\nsecond line\n\n\n\nthird  ")).toBe("first line\nsecond line\n\nthird");
  expect(normalizeQuoteText("a\u00a0b")).toBe("a b");
  expect(normalizeQuoteText(" \n\t ")).toBeUndefined();
  expect(normalizeQuoteText("x".repeat(MAX_QUOTE_CHARS + 10))).toHaveLength(MAX_QUOTE_CHARS);
});

test("quotes precede the message as blockquotes and every quoted line reaches the model", () => {
  const prompt = promptWithQuotes([{ text: "Use `bun test`.\n\nThen typecheck." }, { text: "Second quote" }], "Why both?");
  expect(prompt).toBe("> Use `bun test`.\n>\n> Then typecheck.\n\n> Second quote\n\nWhy both?");
  expect(promptWithQuotes([], "plain")).toBe("plain");
  expect(promptWithQuotes([{ text: "only a quote" }], "  ")).toBe("> only a quote");
  expect(quoteSourceLabel("reasoning")).toBe("引用思考过程");
});
