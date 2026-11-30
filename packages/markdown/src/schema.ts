import { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";

const baseAttributes = defaultSchema.attributes ?? {};

/**
 * GitHub's sanitize schema plus the few tags models use for presentation.
 * Everything outside it is shown as literal text (see unknown-html.ts), and
 * sanitize still removes event handlers, inline styles and unsafe protocols.
 */
export const sanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  tagNames: [...new Set([...(defaultSchema.tagNames ?? []), "details", "summary", "kbd", "sub", "sup", "ins", "del", "mark", "abbr"])],
  attributes: {
    ...baseAttributes,
    details: [...(baseAttributes.details ?? []), "open"],
    abbr: ["title"],
    // remark-math marks its nodes on <code>; they are typeset after sanitize.
    code: [["className", /^language-./, "math-inline", "math-display"]],
  },
  protocols: {
    ...defaultSchema.protocols,
    // file: links survive only until the file-reference pass turns them into
    // host actions; the URL policy drops any that remain.
    href: [...(defaultSchema.protocols?.href ?? []), "file"],
  },
};

export const allowedTagNames: ReadonlySet<string> = new Set((sanitizeSchema.tagNames ?? []).map((name) => name.toLowerCase()));
