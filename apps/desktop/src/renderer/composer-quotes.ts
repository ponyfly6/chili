/** Text the person quoted from a finished reply or its reasoning, waiting in the composer. */
export interface ComposerQuote {
  id: string;
  text: string;
  source: QuoteSource;
}
export type QuoteSource = "reply" | "reasoning";

/** Long enough for several paragraphs; a quote is context for one message, not a document. */
export const MAX_QUOTE_CHARS = 20_000;

/** The selected text as the person saw it, without the browser's non-breaking spaces or CR line ends. */
export function normalizeQuoteText(text: string): string | undefined {
  const normalized = text.replace(/\r\n?/gu, "\n").replace(/\u00a0/gu, " ").replace(/\n{3,}/gu, "\n\n").trim();
  return normalized ? normalized.slice(0, MAX_QUOTE_CHARS) : undefined;
}

export function quoteSourceLabel(source: QuoteSource): string {
  return source === "reasoning" ? "引用思考过程" : "引用回复";
}

/**
 * Quotes travel as Markdown blockquotes ahead of the person's words, so the model reads the
 * selected original and the conversation shows it as a quote.
 */
export function promptWithQuotes(quotes: readonly Pick<ComposerQuote, "text">[], text: string): string {
  const blocks = quotes.map((quote) => quote.text.split("\n").map((line) => line ? `> ${line}` : ">").join("\n"));
  return [...blocks, text].filter((part) => part.trim()).join("\n\n");
}
